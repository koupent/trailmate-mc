import { action, sequence } from '../behaviorTree/bt.js';
import { beginDeathReturnAfterSpawn, captureDeathState } from '../deathRecovery.js';
import { applyJumpHitboxFix } from '../hitboxFix.js';

export function createLifecycleTrees() {
    const fixHitbox = () => action('段差移動の互換性を整える', async (ctx) => {
        await applyJumpHitboxFix(ctx.bot);
        return true;
    });
    return {
        spawn: sequence('スポーンの準備', [
            fixHitbox(),
            action('最初の装備を整える', async (ctx) => {
                await ctx.agent.companion.autoEquip.equipBest();
                return true;
            })
        ]),
        ready: action('ゲーム内で準備完了を知らせる', ({ agent }) => {
            void agent.companion?.dialogue?.speakNotice('boot_ready', { name: agent.name })
                .catch(() => console.warn('[companion] ready notice failed'));
            return true;
        }),
        death: action('死亡地点を記録して知らせる', (ctx) => {
            const pos = captureDeathState(ctx);
            if (pos && [pos.x, pos.y, pos.z].every(Number.isFinite)) {
                const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z);
                console.log('[companion] death recorded', `at ${x},${y},${z}`);
                void ctx.agent.companion?.dialogue?.speakNotice('death_location', { x, y, z }, { cooldownMs: 0 })
                    .catch(() => console.warn('[companion] death location notice failed'));
            } else {
                console.log('[companion] death recorded (no position)');
            }
            return true;
        }),
        respawn: sequence('リスポーンの準備', [
            action('死亡地点に戻る準備をする', (ctx) => {
                if (ctx.bot.entity?.position) ctx.stuck?.reset?.(ctx.bot.entity.position);
                if (beginDeathReturnAfterSpawn(ctx)) {
                    console.log('[companion] death return started after respawn');
                }
                return true;
            }),
            fixHitbox()
        ])
    };
}
