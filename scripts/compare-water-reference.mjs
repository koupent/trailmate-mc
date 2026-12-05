/** Compare a labelled live fixture to the model with the same recorded owner input. */
import { readFile, writeFile } from 'node:fs/promises';
import { Vec3 } from 'vec3';
import { headInWater } from '../src/companion/movement/waterNavigation.js';
import { WaterSimulation } from '../src/simulator/WaterSimulation.js';
import { WaterActivityRecorder } from '../src/diagnostics/WaterActivityRecorder.js';

const [capture, output] = process.argv.slice(2);
if (!capture || !output) {
    throw new Error('Usage: node --import tsx scripts/compare-water-reference.mjs LIVE.jsonl REPORT.json');
}

const records = (await readFile(capture, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
const start = records.find(record => record.fixture === 'follow_cycle_start');
if (!start?.regions || !start.initial?.owner?.position || !Number.isFinite(start.initialAirTicks)
    || !Number.isFinite(start.initial.physics?.yaw)) {
    throw new Error('Capture the same follow-cycle fixture with its world, initial pose, and raw air.');
}
const live = records.filter(record => record.event === 'sample' && record.session === start.session && record.at > start.at);
if (live.length < 16 || live.some((record, index) => !record.owner?.position
    || record.owner.id !== start.initial.owner.id || record.at - (live[index - 1]?.at ?? start.at) > 500)) {
    throw new Error('Reference has missing owner data, a changed owner, or a gap longer than 500 ms.');
}
const input = [{ ...start.initial, at: start.at }, ...live];
let inputIndex = 0;
const initial = start.initial;
const sim = new WaterSimulation('deep-dive', {
    blockRegions: start.regions,
    initialBotPosition: [initial.position.x, initial.position.y, initial.position.z],
    initialYaw: initial.physics.yaw,
    ownerMotion(seconds) {
        const at = start.at + seconds * 1000;
        while (inputIndex + 1 < input.length && input[inputIndex + 1].at <= at) inputIndex++;
        return input[inputIndex].owner.position;
    }
});
sim.bot.entity.pitch = initial.physics.pitch ?? 0;
sim.bot.entity.eyeHeight = initial.physics.eyeHeight ?? 1.62;
sim.bot.entity.onGround = initial.physics.onGround;
sim.bot.entity.isInWater = initial.water.physics;
sim.bot.entity.velocity.set(initial.velocity.x, initial.velocity.y, initial.velocity.z);
sim.bot.health = initial.health;
sim.bot.food = initial.food;
sim.bot.foodSaturation = initial.saturation;
sim.bot.oxygenLevel = initial.oxygen;
sim.air = start.initialAirTicks;
for (const [key, value] of Object.entries(initial.controls)) sim.bot.setControlState(key, value);

const simulatedHost = { ...sim.ctx.agent, companion: { ctx: sim.ctx, manager: sim.manager } };
const recorder = new WaterActivityRecorder(simulatedHost, { timer: false, log: {
    mode: 'off', listeners: new Set(), flush() {}
} });
const fields = {
    position: row => row.position,
    headInWater: row => row.water.head,
    oxygen: row => row.oxygen,
    fsm: row => row.fsm,
    phase: row => row.navigation?.phase ?? null,
    controls: row => row.controls,
    health: row => row.health,
    ownerPosition: row => row.owner.position
};
const extract = sample => Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, value(sample)]));
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const firstSustained = {};
const runs = {};
const timeline = [];
try {
    for (const sample of live) {
        const elapsedMs = sample.at - start.at;
        const targetTick = Math.round(elapsedMs / 50);
        await sim.step(targetTick - sim.tick);
        const reference = extract(sample);
        const model = extract(recorder.snapshot());
        // Probe the same coordinates separately, so drift cannot masquerade
        // as different terrain or a different breathability check.
        const probe = {
            modelHeadAtReference: headInWater(sim.bot, sample.position),
            blockDifferences: sample.blocks.flatMap(({ position, name }) => {
                const modeledName = sim.bot.blockAt(new Vec3(position.x, position.y, position.z))?.name ?? null;
                return modeledName === name ? [] : [{ position, reference: name, model: modeledName }];
            })
        };
        const positionError = distance(reference.position, model.position);
        const divergences = {
            position: positionError > 0.5,
            headInWater: reference.headInWater !== model.headInWater,
            oxygen: Number.isFinite(reference.oxygen) && Number.isFinite(model.oxygen)
                && Math.abs(reference.oxygen - model.oxygen) > 1,
            fsm: reference.fsm !== model.fsm,
            phase: reference.phase !== model.phase,
            controls: Object.keys(reference.controls).some(key => reference.controls[key] !== model.controls[key])
        };
        timeline.push({ elapsedMs, modelTick: sim.tick, positionError, reference, model, probe });
        for (const [key, differs] of Object.entries(divergences)) {
            if (!differs) { delete runs[key]; continue; }
            runs[key] ??= { start: timeline.at(-1), length: 0 };
            runs[key].length++;
            if (runs[key].length === 3 && !firstSustained[key]) {
                const row = runs[key].start;
                firstSustained[key] = { elapsedMs: row.elapsedMs, reference: row.reference[key], model: row.model[key] };
            }
        }
    }
} finally { recorder.close(); }

function milestones(source) {
    const stage = (predicate, after = -1) => timeline.findIndex((row, index) => index > after && predicate(row[source]));
    const reachedPlayerDepth = row => row.headInWater && ['following', 'near'].includes(row.phase)
        && distance(row.position, row.ownerPosition) <= 4 && Math.abs(row.position.y - row.ownerPosition.y) <= 1.2;
    const dive = stage(reachedPlayerDepth);
    const returning = dive < 0 ? -1 : stage(row => row.phase === 'returning', dive);
    const full = returning < 0 ? -1 : stage(row => !row.headInWater && row.oxygen === 20, returning);
    const redive = full < 0 ? -1 : stage(reachedPlayerDepth, full);
    const oxygen = timeline.map(row => row[source].oxygen).filter(Number.isFinite);
    const health = timeline.map(row => row[source].health).filter(Number.isFinite);
    return {
        diveMs: timeline[dive]?.elapsedMs ?? null,
        returnMs: timeline[returning]?.elapsedMs ?? null,
        recoveredMs: timeline[full]?.elapsedMs ?? null,
        rediveMs: timeline[redive]?.elapsedMs ?? null,
        minOxygen: oxygen.length ? Math.min(...oxygen) : null,
        minHealth: health.length ? Math.min(...health) : null
    };
}
const report = {
    fixture: 'follow_cycle_start',
    connection: start.connection ?? null,
    minecraftVersion: records.find(record => record.event === 'session' && record.session === start.session)?.minecraftVersion,
    samples: timeline.length,
    durationMs: timeline.at(-1).elapsedMs,
    alignment: 'Marker-relative clock rounded to nearest 50 ms. Recorded owner samples are held until the next sample.',
    thresholds: { positionBlocks: 0.5, oxygenPoints: 1, consecutiveSamples: 3 },
    firstSustained,
    milestones: { reference: milestones('reference'), model: milestones('model') },
    samePositionProbe: {
        headMismatchSamples: timeline.filter(row => row.probe.modelHeadAtReference !== row.reference.headInWater).length,
        terrainMismatchSamples: timeline.filter(row => row.probe.blockDifferences.length > 0).length
    },
    serverCorrectionsMs: records.filter(record => record.event === 'server_correction'
        && record.session === start.session && record.at > start.at).map(record => record.at - start.at),
    timeline
};
await writeFile(output, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ samples: report.samples, firstSustained,
    milestones: report.milestones, samePositionProbe: report.samePositionProbe }, null, 2));
