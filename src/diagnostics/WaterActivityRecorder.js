import { randomUUID } from 'node:crypto';
import { Vec3 } from 'vec3';
import { waterActivityLog } from './WaterActivityLog.js';
import { bodyInWater, headInWater } from '../companion/movement/waterNavigation.js';
import { currentControlOwner } from '../companion/ControlPriority.js';
import { isHostile } from '../world/entities.js';
import { hasLineOfSight } from '../world/lineOfSight.js';

const controls = ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'];
const number = value => Number.isFinite(value) ? Math.round(value * 1000) / 1000 : null;
const point = value => value ? { x: number(value.x), y: number(value.y), z: number(value.z) } : null;
const distance = (a, b) => a && b ? Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) : null;
const entity = value => value ? { id: value.id ?? null, name: value.type === 'player' ? 'player' : value.name,
    position: point(value.position), velocity: point(value.velocity) } : null;

/** Attach to a real Mineflayer bot, not a simulated vitals/physics loop. */
export class WaterActivityRecorder {
    constructor(host, { log = waterActivityLog, now = Date.now, intervalMs = 250, timer = true } = {}) {
        this.host = host; this.bot = host.bot; this.log = log; this.now = now;
        this.session = randomUUID(); this.sequence = 0;
        this.prehistory = []; this.activeUntil = -Infinity; this.started = false;
        this.lastHealth = this.bot.health; this.lastAttackAt = null;
        this.lastProgressAt = now(); this.lastProgressPosition = null; this.lastIssueAt = -Infinity;
        this.handlers = []; this.closed = false; this.lastMetadataAt = -Infinity; this.observationErrors = 0;
        this.intervalMs = intervalMs;
        log.listeners.add(this);
        const on = (emitter, name, handler) => {
            const guarded = (...args) => {
                try { handler(...args); }
                catch (error) { this.observationErrors++; log.error = `観測に失敗しました (${error.name || 'event_error'})`; }
            };
            emitter?.on?.(name, guarded); this.handlers.push(() => emitter?.removeListener?.(name, guarded));
        };
        on(this.bot, 'health', () => {
            const health = this.bot.health;
            const delta = Number.isFinite(this.lastHealth) ? this.lastHealth - health : 0;
            this.lastHealth = health;
            if (delta > 0) this.event('health_loss', { amount: number(delta),
                sinceAttackMs: this.lastAttackAt == null ? null : now() - this.lastAttackAt,
                context: this.snapshot() });
        });
        on(this.bot, 'entityHurt', target => {
            if (target === this.bot.entity || distance(target?.position, this.bot.entity?.position) < 12)
                this.event('hurt_observed', { target: entity(target), self: target === this.bot.entity });
        });
        on(this.bot, 'attackedTarget', target => this.attack(target, 'pvp_event'));
        on(this.bot, 'forcedMove', () => this.event('server_correction', { context: this.snapshot() }));
        on(this.bot, 'death', () => this.event('death', { context: this.snapshot() }));
        on(this.bot, 'spawn', () => {
            this.installAttackObserver();
            this.installControlObserver();
            this.lastHealth = this.bot.health;
            this.lastAttackAt = null;
            this.event('spawn', { position: point(this.bot.entity?.position) });
        });
        // No chat, login, tokens, addresses, or unrestricted packet bodies.
        on(this.bot._client, 'packet', (data, meta) => {
            if (meta.name === 'damage_event' && data.entityId === this.bot.entity?.id) {
                this.event('damage_source', { protocolEntityId: data.entityId,
                    sourceTypeId: data.sourceTypeId, sourceCauseId: data.sourceCauseId,
                    sourceDirectId: data.sourceDirectId, sourcePosition: point(data.sourcePosition),
                    // Java damage-event encodes optional entity IDs as id+1; 0 means absent.
                    cause: data.sourceCauseId > 0 ? entity(this.bot.entities?.[data.sourceCauseId - 1]) : null,
                    direct: data.sourceDirectId > 0 ? entity(this.bot.entities?.[data.sourceDirectId - 1]) : null });
            } else if (meta.name === 'entity_metadata' && data.entityId === this.bot.entity?.id
                && now() - this.lastMetadataAt >= 250) {
                this.lastMetadataAt = now();
                this.event('self_metadata', { values: (data.metadata || []).filter(item => [0, 1, 6].includes(item.key))
                    .map(item => ({ key: item.key, value: typeof item.value === 'number' ? item.value : null })) });
            } else if (meta.name === 'update_health') {
                this.event('server_vitals', { health: number(data.health), food: number(data.food), saturation: number(data.foodSaturation) });
            }
        });
        this.installAttackObserver();
        this.installControlObserver();
        on(this.bot, 'end', reason => { this.event('disconnect', { reason: String(reason || '').slice(0, 120) }); this.close(); });
        if (timer) { this.timer = setInterval(() => this.sample(), intervalMs); this.timer.unref?.(); }
    }
    installAttackObserver() {
        // Mineflayer installs attack during plugin injection, after createBot.
        if (this.attackWrapper || typeof this.bot.attack !== 'function') return;
        const original = this.bot.attack, recorder = this;
        const wrapper = function (target, ...args) {
            try { recorder.attack(target, 'bot.attack'); } catch { /* Keep original attack execution. */ }
            try { return original.call(this, target, ...args); }
            catch (error) {
                try { recorder.event('attack_error', { targetId: target?.id ?? null, error: error.name }); } catch {}
                throw error;
            }
        };
        this.attackWrapper = wrapper; this.bot.attack = wrapper;
        this.handlers.push(() => { if (this.bot.attack === wrapper) this.bot.attack = original; });
    }
    installControlObserver() {
        if (this.controlWrapper || typeof this.bot.setControlState !== 'function') return;
        const original = this.bot.setControlState, recorder = this;
        const wrapper = function (key, value) {
            let previous;
            try { previous = this.getControlState?.(key); } catch {}
            const result = original.call(this, key, value);
            if (previous !== value && controls.includes(key) && recorder.log.mode !== 'off') {
                try {
                    const callers = (new Error().stack?.split('\n') || []).filter(line =>
                        !line.includes('WaterActivityRecorder') && /\/(src|node_modules)\//.test(line))
                        .slice(0, 3).map(frame => frame.match(/\/(src|node_modules)\/[^)\s]+/)?.[0]);
                    const source = callers.find(frame => frame?.startsWith('/src/')) ?? callers[0] ?? null;
                    const ctx = recorder.host.companion?.ctx;
                    recorder.event('control_change', { key, value, source, callers,
                        fsm: recorder.host.companion?.manager?.getActiveFsmId?.() ?? null,
                        controlOwner: ctx ? currentControlOwner(ctx) : null });
                } catch { /* Observe after applying the original control; do not affect it. */ }
            }
            return result;
        };
        this.controlWrapper = wrapper; this.bot.setControlState = wrapper;
        this.handlers.push(() => { if (this.bot.setControlState === wrapper) this.bot.setControlState = original; });
    }
    status() { return { session: this.session, recording: !this.closed && this.active(),
        observationErrors: this.observationErrors,
        attackObserverCurrent: typeof this.attackWrapper === 'function' && this.bot.attack === this.attackWrapper,
        controlObserverCurrent: typeof this.controlWrapper === 'function' && this.bot.setControlState === this.controlWrapper,
        lastIssue: this.lastIssue ?? null }; }
    active() { return this.log.mode === 'on' || (this.log.mode === 'auto' && this.now() <= this.activeUntil); }
    modeChanged() {
        this.prehistory = []; this.started = false; this.activeUntil = -Infinity;
        this.event('mode_changed', { mode: this.log.mode });
    }
    attack(target, source) {
        this.lastAttackAt = this.now();
        this.event(source === 'bot.attack' ? 'attack_attempt' : 'pvp_attack_reported',
            { source, target: entity(target), distance: number(distance(target?.position, this.bot.entity?.position)) });
    }
    event(event, payload = {}) {
        if (this.closed || this.log.mode === 'off') return;
        const record = { schema: 1, at: this.now(), session: this.session, seq: ++this.sequence, event, ...payload };
        // Deep copy before retaining past state; controls/metadata/BTs are mutable.
        const copy = JSON.parse(JSON.stringify(record));
        if (this.active()) {
            if (!this.started) {
                this.log.record({ schema: 1, at: this.now(), session: this.session, event: 'session',
                    version: process.env.TRAILMATE_VERSION || 'dev', minecraftVersion: this.bot.version,
                    nodeVersion: process.version,
                    protocolVersion: this.bot._client?.protocolVersion, sampleIntervalMs: this.intervalMs });
                for (const before of this.prehistory) this.log.record(before);
                this.prehistory = []; this.started = true;
            }
            this.log.record(copy);
        } else {
            this.started = false;
            this.prehistory.push(copy);
            while (this.prehistory.length > 512 || this.prehistory[0]?.at < this.now() - 30000) this.prehistory.shift();
        }
    }
    snapshot() {
        const { bot, host } = this;
        const companion = host.companion, ctx = companion?.ctx, manager = companion?.manager;
        const position = bot.entity?.position, owner = ctx?.ownerEntity;
        const navigation = ctx?.waterSurvival?.airStatus ?? ctx?.hazardEscape?.airStatus ?? manager?.followMode?._swim?.status;
        const bt = [];
        const visit = node => {
            if (!node || bt.length >= 24) return;
            if (node.status != null) bt.push({ kind: node.kind, label: node.label, status: node.status });
            for (const child of node.children || []) visit(child);
        };
        visit(manager?.root?.activeState?.tree);
        const nearby = Object.values(bot.entities || {}).filter(other => other !== bot.entity && other.type !== 'player'
            && other.position && distance(other.position, position) <= 16)
            .sort((a, b) => distance(a.position, position) - distance(b.position, position)).slice(0, 8)
            .map(other => ({ ...entity(other), hostile: isHostile(other), distance: number(distance(other.position, position)),
                lineOfSight: bot.world?.raycast && other.position?.offset ? hasLineOfSight(bot, other) : null }));
        const blocks = position ? [[0, -0.1, 0], [0, 0.1, 0], [0, bot.entity.eyeHeight ?? 1.62, 0], [0, 2, 0],
            [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]].map(([x, y, z]) => {
            const p = new Vec3(position.x + x, position.y + y, position.z + z).floored();
            const block = bot.blockAt?.(p);
            return { position: point(p), name: block?.name ?? null, stateId: block?.stateId ?? null,
                boundingBox: block?.boundingBox ?? null };
        }) : [];
        return { position: point(position), velocity: point(bot.entity?.velocity),
            health: number(bot.health), food: number(bot.food), saturation: number(bot.foodSaturation), oxygen: number(bot.oxygenLevel),
            dimension: bot.game?.dimension ?? null,
            water: { body: bodyInWater(bot), head: headInWater(bot), physics: bot.entity?.isInWater ?? null },
            physics: { onGround: bot.entity?.onGround, collidedHorizontally: bot.entity?.isCollidedHorizontally,
                yaw: number(bot.entity?.yaw), pitch: number(bot.entity?.pitch),
                collidedVertically: bot.entity?.isCollidedVertically, eyeHeight: number(bot.entity?.eyeHeight),
                height: number(bot.entity?.height), width: number(bot.entity?.width) },
            owner: entity(owner), ownerDistance: number(distance(owner?.position, position)),
            followDistance: number(ctx?.config?.follow_distance ?? 3),
            controls: Object.fromEntries(controls.map(key => [key, Boolean(bot.getControlState?.(key))])),
            mode: manager?.getCurrentModeId?.() ?? null, fsm: manager?.getActiveFsmId?.() ?? null,
            fsmHistory: (manager?.transitionHistory ?? []).slice(-8).map(item => ({ ...item })), bt,
            controlOwner: ctx ? currentControlOwner(ctx, manager?.getCurrentModeId?.()) : null,
            loopBusy: companion?._loopBusy ?? null, fsmBusy: manager?._busy ?? null,
            movement: bot._trailmateMovementDiagnostics?.snapshot?.() ?? null,
            path: { status: ctx?.movement?.status ?? null, moving: bot.pathfinder?.isMoving?.() ?? null,
                goal: { kind: bot.pathfinder?.goal?.constructor?.name ?? null,
                    position: point(bot.pathfinder?.goal?.entity?.position ?? bot.pathfinder?.goal),
                    range: number(bot.pathfinder?.goal?.range) }, role: ctx?.movement?._goalRole ?? null },
            navigation: navigation ?? null,
            returnRoute: (ctx?.waterSurvival?._airPlan?.points ?? ctx?.hazardEscape?._airPlan?.points ?? []).slice(0, 16).map(point),
            followRoute: (manager?.followMode?._swim?.plan?.points ?? []).slice(0, 16).map(point),
            plannedOwner: point(manager?.followMode?._swim?.plannedOwner),
            combat: host.reflexes?.diagnosticSnapshot?.() ?? { target: entity(bot.pvp?.target) },
            equipment: { held: bot.heldItem?.name ?? null, offhand: bot.inventory?.slots?.[45]?.name ?? null },
            nearby, blocks };
    }
    sample() {
        if (this.closed || this.log.mode === 'off' || !this.bot.entity?.position) return;
        try {
            this.installAttackObserver();
            this.installControlObserver();
            const owner = this.host.companion?.ctx?.ownerEntity;
            if (bodyInWater(this.bot) || (owner?.position && bodyInWater(this.bot, owner.position))) this.activeUntil = this.now() + 30000;
            const snapshot = this.snapshot();
            this.event('sample', snapshot);
            const position = this.bot.entity.position;
            const gap = Math.hypot((owner?.position?.x ?? position.x) - position.x,
                (owner?.position?.z ?? position.z) - position.z);
            const horizontal = gap > Math.max(5, snapshot.followDistance + 2);
            const progress = !this.lastProgressPosition ? Infinity : horizontal
                ? Math.hypot(position.x - this.lastProgressPosition.x, position.z - this.lastProgressPosition.z)
                : distance(position, this.lastProgressPosition);
            if (progress >= 0.2 || this.horizontalProgress !== horizontal) {
                this.lastProgressAt = this.now(); this.lastProgressPosition = { ...position };
                this.horizontalProgress = horizontal;
            }
            if (this.active() && snapshot.mode === 'follow' && snapshot.ownerDistance > Math.max(5, snapshot.followDistance + 2)
                && snapshot.controlOwner === 'follow' && this.now() - this.lastProgressAt >= 3000
                && this.now() - this.lastIssueAt >= 5000) {
                this.lastIssue = { kind: 'follow_stall_suspected', at: this.now(), phase: snapshot.navigation?.phase ?? null };
                this.lastIssueAt = this.now();
                this.event('follow_stall_suspected', { context: snapshot });
            }
        } catch (error) { this.observationErrors++; this.log.error = `観測に失敗しました (${error.name || 'snapshot_error'})`; }
    }
    close() {
        if (this.closed) return;
        this.event('session_end'); this.closed = true;
        clearInterval(this.timer);
        for (const cleanup of this.handlers) cleanup();
        this.log.listeners.delete(this);
        void this.log.flush();
    }
}
