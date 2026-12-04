import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

const filename = process.argv[2];
if (!filename) throw new Error('Usage: node scripts/analyze-water-activity.mjs water-activity.jsonl');
const summary = { records: 0, invalidLines: 0, sessions: {}, events: {}, damageWithoutRecentAttack: [], stalls: [], exportStatus: null };
for await (const line of createInterface({ input: createReadStream(filename), crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { summary.invalidLines++; continue; }
    summary.records++;
    summary.events[record.event] = (summary.events[record.event] || 0) + 1;
    if (record.event === 'export') { summary.exportStatus = record.status; continue; }
    const session = summary.sessions[record.session] ??= { firstAt: record.at, lastAt: record.at,
        samples: 0, waterSamples: 0, minHealth: null, minOxygen: null, fsm: {}, controlOwner: {}, phases: {},
        controlWriters: {}, attackAttempts: 0 };
    session.firstAt = Math.min(session.firstAt, record.at); session.lastAt = Math.max(session.lastAt, record.at);
    if (record.event === 'sample') {
        session.samples++; if (record.water?.body) session.waterSamples++;
        if (Number.isFinite(record.health)) session.minHealth = session.minHealth == null ? record.health : Math.min(session.minHealth, record.health);
        if (Number.isFinite(record.oxygen)) session.minOxygen = session.minOxygen == null ? record.oxygen : Math.min(session.minOxygen, record.oxygen);
        for (const [field, value] of [['fsm', record.fsm], ['controlOwner', record.controlOwner], ['phases', record.navigation?.phase]]) {
            const key = value ?? 'unknown'; session[field][key] = (session[field][key] || 0) + 1;
        }
    }
    if (record.event === 'attack_attempt') session.attackAttempts++;
    if (record.event === 'control_change') {
        const source = record.source ?? 'unknown'; session.controlWriters[source] = (session.controlWriters[source] || 0) + 1;
    }
    if (record.event === 'follow_stall_suspected') summary.stalls.push({ session: record.session,
        at: record.at, position: record.context?.position, phase: record.context?.navigation?.phase });
    if (record.event === 'health_loss' && (record.sinceAttackMs == null || record.sinceAttackMs > 5000)) {
        summary.damageWithoutRecentAttack.push({ session: record.session, at: record.at, amount: record.amount,
            position: record.context?.position, oxygen: record.context?.oxygen,
            fsm: record.context?.fsm, controlOwner: record.context?.controlOwner,
            combat: record.context?.combat,
            nearbyHostiles: record.context?.nearby?.filter(entity => entity.hostile).map(entity => ({ id: entity.id, name: entity.name, distance: entity.distance })) });
    }
    // Bound incident output for very long captures while retaining session totals.
    if (summary.stalls.length > 50) summary.stalls.shift();
    if (summary.damageWithoutRecentAttack.length > 50) summary.damageWithoutRecentAttack.shift();
}
console.log(JSON.stringify({ ...summary,
    note: 'A health loss may be drowning, falling, or an attack. Nearby enemies alone do not identify the damage source. Missing records and rotation limit conclusions.' }, null, 2));
