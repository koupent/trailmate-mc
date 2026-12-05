/** Recorder smoke test and optional underwater follow cycle on a real Java server. */
import { parseArgs } from 'node:util';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import mineflayer from 'mineflayer';
import { bootHost } from '../src/host/BotHost.ts';
import { DEFAULT_COMPANION } from '../src/config.ts';
import { waterActivityLog } from '../src/diagnostics/WaterActivityLog.js';
import { WATER_REFERENCE_REGIONS } from '../src/simulator/waterReferenceFixture.js';

const { values } = parseArgs({ options: { jar: { type: 'string' }, eula: { type: 'string' }, output: { type: 'string' },
    'follow-cycle': { type: 'boolean' }, 'surface-defense': { type: 'boolean' }, 'proxy-jar': { type: 'string' } } });
const followCycle = values['follow-cycle'];
const surfaceDefense = values['surface-defense'];
if (followCycle && surfaceDefense) throw new Error('Choose one verification scenario.');
if (!values.jar || !values.eula || !values.output) throw new Error('Required: --jar server.jar --eula accepted/eula.txt --output NEW_DIRECTORY');
const eula = await readFile(values.eula, 'utf8');
if (!/^\s*eula\s*=\s*true\s*$/m.test(eula)) throw new Error('An existing EULA acceptance is required.');
const output = path.resolve(values.output); await mkdir(output);
waterActivityLog.directory = path.join(output, 'rotated');
waterActivityLog.setMode('auto');
const working = await mkdtemp(path.join(tmpdir(), 'water-log-server-'));
await writeFile(path.join(working, 'eula.txt'), eula);
const freePort = () => new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
        const port = probe.address().port; probe.close(() => resolve(port));
    });
});
const port = await freePort();
await writeFile(path.join(working, 'server.properties'), [
    'server-ip=127.0.0.1', `server-port=${port}`, 'online-mode=false', 'spawn-protection=0',
    'level-type=minecraft:flat', 'generate-structures=false', 'difficulty=normal',
    'view-distance=4', 'simulation-distance=4', 'max-players=3'
].join('\n'));
const server = spawn('java', ['-Xms512M', '-Xmx1G', '-jar', path.resolve(values.jar), 'nogui'], { cwd: working });
let ready = false, exited = false, stopping = false, failure, owner, host;
const serverLogs = [];
for (const stream of [server.stdout, server.stderr]) {
    stream.setEncoding('utf8'); stream.on('data', text => {
        serverLogs.push(text); if (text.includes('Done (')) ready = true;
    });
}
server.on('exit', () => { exited = true; if (!stopping) failure = new Error('Server exited early'); });
server.on('error', error => { failure = error; });
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
async function until(predicate, timeout = 30000) {
    const deadline = Date.now() + timeout;
    while (!predicate()) {
        if (failure) throw failure;
        if (Date.now() > deadline) throw new Error('Reference server timed out');
        await delay(100);
    }
}
const command = text => server.stdin.write(`${text}\n`);
let report, proxy;
const proxyLogs = [];
async function startProxy(jar) {
    const proxyPort = await freePort();
    const proxyDir = path.join(working, 'via');
    await mkdir(proxyDir);
    await writeFile(path.join(proxyDir, 'viaproxy.yml'), [
        'bind-address: 127.0.0.1:' + proxyPort, 'target-address: 127.0.0.1:' + port,
        'target-version: 1.21.6', 'proxy-online-mode: false', 'auth-method: NONE'
    ].join('\n'));
    proxy = spawn('java', ['-Xmx512M', '-jar', path.resolve(jar),
        'config', 'viaproxy.yml'], { cwd: proxyDir });
    proxy.on('error', error => { failure = error; });
    proxy.on('exit', code => { if (!stopping) failure = new Error('ViaProxy exited early: ' + code); });
    for (const stream of [proxy.stdout, proxy.stderr]) stream.on('data', buffer => proxyLogs.push(String(buffer)));
    const deadline = Date.now() + 40000;
    while (true) {
        if (failure) throw failure;
        const connected = await new Promise(resolve => {
            const socket = createConnection(proxyPort, '127.0.0.1');
            socket.once('connect', () => { socket.destroy(); resolve(true); });
            socket.once('error', () => resolve(false));
        });
        if (connected) break;
        if (Date.now() > deadline) throw new Error('ViaProxy failed to listen');
        await delay(250);
    }
    return proxyPort;
}
try {
    await until(() => ready, 120000);
    for (const text of ['gamerule doMobSpawning false', 'gamerule doDaylightCycle false', 'time set midnight',
        'forceload add -16 -16 32 16',
        ...WATER_REFERENCE_REGIONS.map(({ from, to, block }) => `fill ${from.join(' ')} ${to.join(' ')} ${block}`)
    ]) command(text);
    const botPort = values['proxy-jar'] ? await startProxy(values['proxy-jar']) : port;
    owner = mineflayer.createBot({ host: '127.0.0.1', port, username: 'WaterLogOwner', auth: 'offline', version: '1.21.6' });
    owner.on('error', error => { failure = error; });
    await until(() => owner.entity && owner.game);
    host = await bootHost({ host: '127.0.0.1', port: botPort, auth: 'offline', botName: 'WaterLogBot',
        minecraft_version: '1.21.6', language: 'ja', chat_ingame: false,
        companion: { ...DEFAULT_COMPANION,
            chat: { ...DEFAULT_COMPANION.chat, enabled: false }, owner_work: { enabled: false },
            eye_contact: { enabled: false },
            reflexes: { ...DEFAULT_COMPANION.reflexes, torch_placing: false,
                combat_learning: { ...DEFAULT_COMPANION.reflexes.combat_learning, enabled: false } } } });
    host.bot.on('error', error => { failure = error; });
    host.companion.manager.pause();
    host.companion.ctx.ownerName = owner.username;
    for (const text of ['give WaterLogBot minecraft:iron_sword', 'give WaterLogBot minecraft:cooked_beef 32',
        'effect give WaterLogOwner minecraft:water_breathing infinite 0 true',
        'tp WaterLogOwner 14.5 76 0.5', 'tp WaterLogBot 5.5 76 0.5']) command(text);
    await delay(2500);
    await host.bot.waitForChunksToLoad();
    if (followCycle) {
        const atSurface = once(host.bot, 'forcedMove', { signal: AbortSignal.timeout(10000) });
        command('tp WaterLogBot 11.5 79 0.5');
        await atSurface;
        const manager = host.companion.manager;
        const tick = manager.tick;
        manager.tick = function (...args) {
            if (!this._busy) {
                this.tick = tick;
                host.waterActivity.event('verification_marker', { fixture: 'follow_cycle_start',
                    regions: WATER_REFERENCE_REGIONS, initial: host.waterActivity.snapshot(),
                    initialAirTicks: host.bot.entity.metadata?.[1] ?? null,
                    connection: values['proxy-jar'] ? 'ViaProxy' : 'direct' });
            }
            return tick.apply(this, args);
        };
    }
    host.companion.manager.resume();
    const started = Date.now();
    let summoned = false, injectedDamage = false;
    while (Date.now() - started < (followCycle ? 55000 : 30000) && !failure) {
        const elapsed = Date.now() - started;
        owner.setControlState('jump', owner.entity.position.y < 76);
        if (!followCycle && elapsed > 4000 && !summoned) {
            summoned = true;
            const p = host.bot.entity.position;
            host.waterActivity.event('verification_marker', { fixture: 'summon_drowned' });
            if (surfaceDefense) {
                command('tp WaterLogBot 11.5 79 0.5');
                // Hold the actors in melee range to isolate recovery ownership
                // from the separate question of closing on a moving attacker.
                command('attribute WaterLogBot minecraft:knockback_resistance base set 1');
                command('summon minecraft:drowned 12.75 78.6 0.5 {NoAI:1b,NoGravity:1b,PersistenceRequired:1b}');
                command('damage WaterLogBot 14 minecraft:mob_attack by @e[type=minecraft:drowned,limit=1]');
                injectedDamage = true;
            } else {
                command(`summon minecraft:drowned ${p.x + 1.3} ${p.y} ${p.z} {PersistenceRequired:1b}`);
            }
        }
        if (!followCycle && elapsed > 10000 && !injectedDamage && host.bot.health > 3) {
            injectedDamage = true;
            // Explicit controlled damage checks event collection independently
            // of the drowned's AI. It is labelled and never called natural damage.
            host.waterActivity.event('verification_marker', { fixture: 'controlled_server_damage' });
            command('damage WaterLogBot 2 minecraft:mob_attack by @e[type=minecraft:drowned,limit=1]');
        }
        await delay(100);
    }
    if (failure) throw failure;
    host.waterActivity.close();
    const text = await waterActivityLog.exportText();
    await writeFile(path.join(output, 'water-activity.jsonl'), text);
    const records = text.trim().split('\n').map(line => JSON.parse(line));
    const startIndex = followCycle ? records.findIndex(record => record.fixture === 'follow_cycle_start') : 0;
    assert.ok(startIndex >= 0, 'follow cycle start marker must be recorded');
    const samples = records.slice(startIndex).filter(record => record.event === 'sample');
    const events = Object.fromEntries([...new Set(records.map(record => record.event))].map(event =>
        [event, records.filter(record => record.event === event).length]));
    assert.ok(samples.length >= 80, `too few live samples: ${samples.length}`);
    assert.ok(samples.some(sample => sample.water.head && Number.isFinite(sample.oxygen)), 'actual server oxygen must be observed');
    if (surfaceDefense) {
        const hit = records.find(record => record.event === 'health_loss' && record.context?.health <= 8);
        assert.ok(hit, 'the controlled drowned hit must trigger low-health recovery');
        const attack = records.find(record => record.event === 'attack_attempt' && record.at >= hit.at
            && record.at < hit.at + 2500 && record.target?.name === 'drowned');
        assert.ok(attack, 'must strike the drowned during the recovery window');
        const recovery = samples.find(sample => sample.at >= hit.at && sample.at < attack.at + 500
            && sample.navigation?.reason === 'low-vitals' && sample.navigation.phase === 'recovering'
            && sample.oxygen === 20 && !sample.water.head);
        assert.ok(recovery, 'must retain breathable recovery during the strike');
        report = { surfaceDefenseVerified: true, events, healthAfterControlledHit: hit.context.health,
            strikeDelayMs: attack.at - hit.at };
    } else if (followCycle) {
        const playerReached = sample => sample.water.head && sample.navigation?.phase === 'following'
            && sample.ownerDistance <= 4 && Math.abs(sample.position.y - sample.owner.position.y) <= 1.2;
        const dive = samples.findIndex(playerReached);
        const returning = samples.findIndex((sample, index) => index > dive && sample.navigation?.phase === 'returning');
        const recovery = samples.findIndex((sample, index) => index > returning
            && sample.navigation?.phase === 'recovering' && !sample.water.head);
        // The controller can resume follow in the same tick as the air reaches 20.
        const full = samples.findIndex((sample, index) => index > recovery && !sample.water.head && sample.oxygen === 20);
        const redive = samples.findIndex((sample, index) => index > full && playerReached(sample));
        assert.ok(dive >= 0 && returning > dive && recovery > returning && full > recovery && redive > full,
            `expected dive, return, recovery, full air, re-dive: ${[dive, returning, recovery, full, redive]}`);
        assert.equal(events.death ?? 0, 0);
        assert.ok(samples.every(sample => sample.health === 20), 'air cycle must not cost health');
        report = { followCycleVerified: true, minecraftVersion: '1.21.6', samples: samples.length, events,
            stages: { dive: samples[dive].at, returning: samples[returning].at,
                recovery: samples[recovery].at, full: samples[full].at, redive: samples[redive].at },
            minOxygen: Math.min(...samples.filter(sample => Number.isFinite(sample.oxygen)).map(sample => sample.oxygen)) };
    } else {
        assert.ok(samples.some(sample => sample.nearby.some(entity => entity.name === 'drowned')), 'drowned must appear in observations');
        assert.ok(samples.some(sample => typeof sample.controls.forward === 'boolean'));
        assert.ok(events.health_loss > 0, 'server health loss must be captured');
        assert.ok(events.server_vitals > 0, 'actual health packets must be captured');
        assert.ok(events.damage_source > 0, 'server damage-source packet must be captured');
        assert.ok(events.attack_attempt > 0, 'autonomous real attack calls must be observed');
        assert.ok(events.control_change > 0, 'actual control writes must be observed');
        assert.equal(waterActivityLog.dropped, 0);
        assert.equal(waterActivityLog.error, null);
        report = { recorderVerified: true, gameplayAccepted: false, minecraftVersion: '1.21.6', events,
            samples: samples.length, serverDirectory: working, controlledDamage: injectedDamage,
            note: 'Verifies collection, not swimming or combat correctness. Includes labelled controlled server damage.' };
    }
} catch (error) { failure = error; report = { recorderVerified: false, error: error.message, serverDirectory: working }; }
finally {
    stopping = true;
    if (host) { clearInterval(host.companion?._interval); host.waterActivity?.close(); host.bot.quit(); }
    owner?.quit();
    proxy?.kill();
    if (!exited) {
        command('stop');
        const deadline = Date.now() + 15000;
        while (!exited && Date.now() < deadline) await delay(100);
        if (!exited) server.kill();
    }
    if (proxyLogs.length) await writeFile(path.join(output, 'viaproxy.log'), proxyLogs.join(''));
    await writeFile(path.join(output, 'server.log'), serverLogs.join(''));
    await writeFile(path.join(output, 'result.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
}
if (failure) process.exitCode = 1;
