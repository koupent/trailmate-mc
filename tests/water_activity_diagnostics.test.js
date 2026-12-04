import { it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readFile, readdir, stat, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Vec3 } from 'vec3';
import { WaterActivityLog } from '../src/diagnostics/WaterActivityLog.js';
import { WaterActivityRecorder } from '../src/diagnostics/WaterActivityRecorder.js';
import { createControlState, startControlServer } from '../src/runtime/controlServer.ts';
import { proxyWaterActivity } from '../dashboard/waterActivity.mjs';

async function fixture(t, options = {}) {
    const directory = await mkdtemp(path.join(tmpdir(), 'water-log-test-'));
    const log = new WaterActivityLog({ directory, ...options });
    let time = 0, wet = false, attacks = 0;
    const bot = new EventEmitter();
    Object.assign(bot, {
        _client: new EventEmitter(), health: 20, food: 20, oxygenLevel: 20, version: '1.21.6',
        entity: { id: 1, position: new Vec3(0.5, 64, 0.5), velocity: new Vec3(0, 0, 0), eyeHeight: 1.62 },
        entities: {}, players: {},
        blockAt: () => ({ name: wet ? 'water' : 'air', boundingBox: 'empty', stateId: wet ? 34 : 0 }),
        controlState: {}, getControlState: key => key === 'forward',
        attack() { attacks++; return 'original-result'; }
    });
    // Actual Mineflayer exposes non-enumerable controlState getters.
    Object.defineProperty(bot.controlState, 'forward', { get: () => true });
    const manager = { getCurrentModeId: () => 'follow', getActiveFsmId: () => 'normal',
        followMode: { _swim: { status: { phase: 'blocked' } } } };
    const host = { bot, companion: { manager, ctx: { bot,
        ownerEntity: { id: 2, name: 'private-name', type: 'player', position: new Vec3(10, 64, 0.5) } } } };
    host.companion.ctx.agent = host;
    const recorder = new WaterActivityRecorder(host, { log, now: () => time, timer: false });
    t.after(async () => { recorder.close(); await log.flush(); await rm(directory, { recursive: true, force: true }); });
    return { log, bot, host, recorder, setTime: value => { time = value; },
        setWet: value => { wet = value; }, attacks: () => attacks };
}
const parse = text => text.trim().split('\n').map(line => JSON.parse(line));

it('automatically captures immutable prehistory, water vitals, damage and real attack attempts without changing controls', async t => {
    const f = await fixture(t);
    f.recorder.sample(); f.setTime(250); f.recorder.sample();
    assert.equal(f.log.records, 0, 'dry prehistory stays in memory');
    f.setTime(500); f.setWet(true); f.recorder.sample();
    f.bot.health = 16; f.bot.emit('health');
    const target = { id: 9, name: 'drowned', type: 'mob', position: new Vec3(1, 64, 0) };
    assert.equal(f.bot.attack(target), 'original-result');
    assert.equal(f.attacks(), 1);
    f.bot._client.emit('packet', { entityId: 1, sourceCauseId: 10, accessToken: 'never-log-this' }, { name: 'damage_event' });
    f.bot._client.emit('packet', { message: 'private-chat' }, { name: 'player_chat' });
    f.bot.entity.position.x = 8;
    const text = await f.log.exportText();
    const records = parse(text);
    const samples = records.filter(record => record.event === 'sample');
    assert.deepEqual(samples.map(record => record.at), [0, 250, 500]);
    assert.equal(samples[0].position.x, 0.5);
    assert.equal(samples[2].controls.forward, true, 'getter controls must be recorded');
    assert.equal(samples[2].water.head, true);
    assert.equal(records.find(record => record.event === 'health_loss').amount, 4);
    assert.equal(records.find(record => record.event === 'attack_attempt').target.id, 9);
    assert.equal(records.find(record => record.event === 'damage_source').sourceCauseId, 10);
    assert.doesNotMatch(text, /never-log-this|private-chat|private-name/);
    assert.equal(f.bot.getControlState('forward'), true);
});

it('keeps post-water evidence, reports follow stalls, and removes listeners on disconnect', async t => {
    const f = await fixture(t);
    f.setWet(true); f.recorder.sample();
    f.setTime(3250); f.bot.entity.position.y += 0.3; f.recorder.sample();
    assert.equal(f.recorder.status().lastIssue.kind, 'follow_stall_suspected');
    f.setWet(false); f.setTime(5000); f.recorder.sample();
    assert.equal(f.recorder.status().recording, true);
    f.setTime(35000); f.recorder.sample();
    assert.equal(f.recorder.status().recording, false);
    f.bot.emit('end');
    assert.equal(f.bot.listenerCount('health'), 0);
    assert.equal(f.bot._client.listenerCount('packet'), 0);
    assert.equal(f.log.listeners.size, 0);
    await f.log.flush();
});

it('bounds disk and queue use and tolerates disk failure without blocking attacks', async t => {
    const f = await fixture(t, { maxBytes: 1024, fileCount: 2 });
    for (let index = 0; index < 600; index++) f.log.record({ event: 'test', index, text: 'x'.repeat(80) });
    assert.equal(f.log.dropped, 88);
    await f.log.flush();
    const files = await readdir(f.log.directory);
    assert.ok(files.length <= 2);
    for (const file of files) assert.ok((await stat(path.join(f.log.directory, file))).size <= 1024);
    assert.equal(f.log.queued, 0);
    const notDirectory = path.join(f.log.directory, 'not-a-directory');
    await writeFile(notDirectory, 'file');
    f.log.directory = notDirectory;
    f.log.setMode('on'); f.recorder.sample();
    await f.log.flush();
    assert.match(f.log.error, /ログ保存に失敗/);
    assert.equal(f.bot.attack({ id: 9 }), 'original-result');
    assert.equal(f.attacks(), 1);
    await f.log.flush();
});

it('isolates observation exceptions from bot events and attack execution', async t => {
    const f = await fixture(t);
    f.bot.blockAt = () => { throw new Error('chunk unavailable'); };
    f.bot.health = 10;
    assert.doesNotThrow(() => f.bot.emit('health'));
    assert.equal(f.bot.attack({ id: 3 }), 'original-result');
    assert.equal(f.attacks(), 1);
});

it('observes attack APIs installed after bot creation, as in real Mineflayer plugin injection', async t => {
    const f = await fixture(t);
    f.recorder.close();
    delete f.bot.attack;
    const recorder = new WaterActivityRecorder(f.host, { log: f.log, timer: false });
    assert.equal(recorder.status().attackObserverCurrent, false);
    let attacks = 0;
    f.bot.attack = () => { attacks++; return 42; };
    f.bot.emit('spawn');
    f.log.setMode('on');
    assert.equal(f.bot.attack({ id: 4 }), 42);
    assert.equal(attacks, 1);
    recorder.close();
    assert.ok(parse(await f.log.exportText()).some(record => record.event === 'attack_attempt'));
});

it('exports saved JSONL after despawn through the control API and dashboard attachment proxy', async t => {
    const f = await fixture(t);
    f.setWet(true); f.recorder.sample(); f.recorder.close();
    const state = createControlState();
    const control = startControlServer(state, { port: 0, diagnostics: f.log });
    await once(control, 'listening');
    t.after(() => new Promise(resolve => control.close(resolve)));
    const base = `http://127.0.0.1:${control.address().port}`;
    assert.equal((await (await fetch(`${base}/diagnostics/water`)).json()).mode, 'auto');
    const post = mode => fetch(`${base}/diagnostics/water`, { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode }) });
    assert.equal((await post('invalid')).status, 400);
    assert.equal((await (await post('off')).json()).mode, 'off');
    const dashboard = http.createServer((_, response) => { void proxyWaterActivity(response, base, { download: true }); });
    dashboard.listen(0, '127.0.0.1'); await once(dashboard, 'listening');
    t.after(() => new Promise(resolve => dashboard.close(resolve)));
    const response = await fetch(`http://127.0.0.1:${dashboard.address().port}`);
    assert.match(response.headers.get('content-disposition'), /attachment.*water-activity.jsonl/);
    assert.match(response.headers.get('content-type'), /application\/x-ndjson/);
    const records = parse(await response.text());
    assert.ok(records.some(record => record.event === 'sample'));
    assert.ok(records.some(record => record.event === 'session_end'));
});

it('records competing control writes while preserving original state changes and exceptions', async t => {
    const f = await fixture(t);
    f.log.setMode('on');
    let state = true, writes = 0;
    f.bot.getControlState = () => state;
    f.bot.setControlState = (key, value) => {
        if (key !== 'forward') throw new Error('invalid control');
        writes++; state = value; return 17;
    };
    f.bot.emit('spawn');
    assert.equal(f.bot.setControlState('forward', false), 17);
    assert.equal(writes, 1); assert.equal(state, false);
    assert.throws(() => f.bot.setControlState('invalid', true), /invalid control/);
    const records = parse(await f.log.exportText());
    const changes = records.filter(record => record.event === 'control_change');
    assert.equal(changes.length, 1);
    assert.equal(changes[0].value, false);
});
