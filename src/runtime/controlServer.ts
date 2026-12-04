import http from 'node:http';
import dotenv from 'dotenv';
import minecraftData from 'minecraft-data';
import type { AppConfig } from '../config.js';
import { loadConfig } from '../config.js';
import { bootHost, recordChat, type TrailmateHost } from '../host/BotHost.js';
import {
  humanizeSpawnFailure,
  isDuplicateLoginError
} from './spawnErrors.js';
import { itemDisplayNameJa } from '../i18n/itemNames.js';
import { tRetentionCategory } from '../i18n/index.js';
import { applyRetentionConfig } from '../companion/index.js';
import {
  buildRetentionCatalog,
  type RetentionCatalog
} from '../companion/utils/retentionCatalog.js';
import { resolveRetentionPolicy } from '../companion/utils/retentionPolicy.js';
import { ACTION_COMMANDS, MODE_COMMANDS } from '../companion/dialogueParse.js';
import {
  buildMobCatalog,
  listUnsetEncounters,
  setMobHostility
} from '../world/mobHostility.js';
import { settingsSchema } from '../settings/companionSettings.js';
import { waterActivityLog, WaterActivityLog } from '../diagnostics/WaterActivityLog.js';
import { snapshotInventoryFill } from '../companion/utils/inventorySnapshot.js';
import { companionMemory, COMPANION_MEMORY, DASHBOARD_MEMORY, isMinecraftPlayerName, normalizeMemoryNotes } from '../companion/memory.js';

const DUPLICATE_LOGIN_RETRY_DELAY_MS = Number(
  process.env.SPAWN_DUPLICATE_RETRY_DELAY_MS || 12000
);
const SPAWN_MAX_ATTEMPTS = Math.max(
  1,
  Number(process.env.SPAWN_MAX_ATTEMPTS || 3)
);

export type ControlState = {
  host: TrailmateHost | null;
  spawning: boolean;
  lastError: string | null;
};

export function createControlState(): ControlState {
  return {
    host: null,
    spawning: false,
    lastError: null
  };
}

export function startControlServer(
  state: ControlState,
  options: { port?: number; host?: string; diagnostics?: WaterActivityLog } = {}
): http.Server {
  const port = Number(options.port ?? process.env.CONTROL_PORT ?? 8790);
  const bindHost = options.host ?? process.env.CONTROL_BIND ?? '127.0.0.1';
  const diagnostics = options.diagnostics ?? waterActivityLog;

  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
      if (request.method === 'GET' && url.pathname === '/health') {
        return json(response, 200, { ok: true });
      }
      if (url.pathname === '/diagnostics/water' && request.method === 'GET') {
        return json(response, 200, diagnostics.status());
      }
      if (url.pathname === '/diagnostics/water' && request.method === 'POST') {
        const body = (await readJson(request)) as { mode?: unknown };
        if (!['auto', 'on', 'off'].includes(String(body?.mode))) return json(response, 400, { error: 'invalid mode' });
        return json(response, 200, diagnostics.setMode(String(body.mode)));
      }
      if (url.pathname === '/diagnostics/water/export' && request.method === 'GET') {
        const text = await diagnostics.exportText();
        response.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8',
          'content-disposition': 'attachment; filename="water-activity.jsonl"', 'cache-control': 'no-store' });
        response.end(text);
        return;
      }
      if (request.method === 'GET' && url.pathname === '/status') {
        return json(response, 200, buildStatus(state));
      }
      if (request.method === 'POST' && url.pathname === '/spawn') {
        const result = await spawnCompanion(state);
        return json(response, result.ok ? 200 : 409, result);
      }
      if (request.method === 'POST' && url.pathname === '/despawn') {
        const result = await despawnCompanion(state);
        return json(response, result.ok ? 200 : 409, result);
      }
      if (request.method === 'GET' && url.pathname === '/commands') {
        return json(response, 200, { commands: listChatCommands() });
      }
      if (request.method === 'GET' && url.pathname === '/chat') {
        return json(response, 200, { entries: state.host?.chatEntries ?? [] });
      }
      if (url.pathname === '/memory' && request.method === 'GET') {
        return json(response, 200, {
          players: companionMemory.list(),
          onlinePlayers: state.host ? onlinePlayerNames(state.host) : []
        });
      }
      if (url.pathname === '/memory' && request.method === 'PUT') {
        const body = await readJson(request) as { player?: unknown; notes?: unknown; revision?: unknown } | null;
        const notes = normalizeMemoryNotes(body?.notes);
        const { player, revision } = body ?? {};
        if (!notes || typeof player !== 'string' || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
          return json(response, 400, { error: '記憶は最大32項目、項目名は24文字以内、内容は140文字以内で入力してください。' });
        }
        const knownPlayer = state.host && resolveOnlinePlayer(state.host, player);
        if (player !== COMPANION_MEMORY && player !== DASHBOARD_MEMORY && !knownPlayer && !companionMemory.get(player)) {
          return json(response, 404, { error: 'プレイヤーの記憶が見つかりません。' });
        }
        const entry = companionMemory.save(knownPlayer || player, notes, revision);
        if (!entry) return json(response, 409, { error: '会話中に記憶が更新されました。コピーを控えて、いったん閲覧に戻ってください。' });
        return json(response, 200, { ok: true, entry });
      }
      if (request.method === 'POST' && url.pathname === '/chat') {
        const body = await readJson(request) as { kind?: unknown; text?: unknown; player?: unknown } | null;
        const kind = body?.kind;
        const text = typeof body?.text === 'string' ? body.text.trim() : '';
        if ((kind !== 'message' && kind !== 'command') || !text || /[\p{Cc}\u2028\u2029]/u.test(text)
          || (kind === 'command' ? !/^\/\S/.test(text) : text.startsWith('/'))) {
          return json(response, 400, { error: '送信する内容を1行で入力してください。Minecraftコマンドは / から始めてください。' });
        }
        const host = state.host;
        if (!host?.bot.entity || !host.chat_ingame) {
          return json(response, 409, { error: '相棒をスポーンし、ゲーム内チャットを有効にしてください。' });
        }
        let speaker = DASHBOARD_MEMORY;
        if (kind === 'message' && body?.player != null) {
          const online = resolveOnlinePlayer(host, body.player);
          if (!online) return json(response, 409, { error: '選んだプレイヤーが見つかりません。送信者を選び直してください。' });
          speaker = online;
        }
        const addressed = `@${host.bot.username} ${text}`;
        const outgoing = kind === 'command' ? text : `[管理画面] ${addressed}`;
        if (outgoing.length > 256) return json(response, 400, { error: 'メッセージが長すぎます。' });
        host.bot.chat(outgoing);
        recordChat(host, kind, text, speaker !== DASHBOARD_MEMORY ? speaker : undefined);
        const replied = kind === 'message'
          ? Boolean(await host.companion?.manager?.handlePlayerMessage(speaker, addressed, true))
          : undefined;
        return json(response, 200, { replied, entries: host.chatEntries });
      }
      if (request.method === 'POST' && url.pathname === '/command') {
        const body = (await readJson(request)) as { id?: unknown; player?: unknown };
        const result = await runChatCommand(state, String(body?.id ?? ''), body?.player);
        return json(response, result.ok ? 200 : 409, result);
      }
      if (request.method === 'GET' && url.pathname === '/retention/catalog') {
        return json(response, 200, readRetentionCatalog(state));
      }
      if (request.method === 'POST' && url.pathname === '/retention') {
        const body = await readJson(request);
        return json(response, 200, applyRetention(state, body));
      }
      if (request.method === 'GET' && url.pathname === '/settings/schema') {
        return json(response, 200, { categories: settingsSchema() });
      }
      if (request.method === 'GET' && url.pathname === '/mobs/catalog') {
        const { registry, version } = retentionRegistry(state);
        return json(response, 200, { version, mobs: buildMobCatalog(registry as never, Object.keys(loadConfig().mob_hostility)) });
      }
      if (request.method === 'POST' && url.pathname === '/mobs') {
        const body = (await readJson(request)) as { mob_hostility?: unknown };
        return json(response, 200, { ok: true, mob_hostility: setMobHostility(body?.mob_hostility) });
      }
      json(response, 404, { error: 'not found' });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      state.lastError = message;
      json(response, 500, { ok: false, error: message });
    }
  });

  server.listen(port, bindHost, () => {
    console.log(`[trailmate] control API http://${bindHost}:${port} (parked until /spawn)`);
  });

  return server;
}

export async function spawnCompanion(
  state: ControlState,
  config?: AppConfig
): Promise<{ ok: boolean; error?: string; status: ReturnType<typeof buildStatus> }> {
  if (state.spawning) {
    return { ok: false, error: 'already spawning', status: buildStatus(state) };
  }
  if (state.host) {
    return { ok: false, error: 'already spawned', status: buildStatus(state) };
  }

  state.spawning = true;
  state.lastError = null;
  try {
    // Pick up dashboard edits to .env / config.json without recreating the container.
    dotenv.config({ override: true });
    const resolved = config ?? loadConfig();
    setMobHostility(resolved.mob_hostility);
    console.log(`[trailmate] spawning to ${resolved.host}:${resolved.port} as ${resolved.botName}`);

    let host: TrailmateHost | null = null;
    let lastFailure = '';
    for (let attempt = 1; attempt <= SPAWN_MAX_ATTEMPTS; attempt += 1) {
      try {
        if (attempt > 1) {
          console.log(
            `[trailmate] spawn retry ${attempt}/${SPAWN_MAX_ATTEMPTS} after duplicate login`
          );
          state.lastError = humanizeSpawnFailure(lastFailure, {
            retriesExhausted: false
          });
          await sleep(DUPLICATE_LOGIN_RETRY_DELAY_MS);
        }
        host = await bootHost(resolved);
        break;
      } catch (error) {
        lastFailure = error instanceof Error ? error.message : String(error);
        const canRetry =
          isDuplicateLoginError(lastFailure) && attempt < SPAWN_MAX_ATTEMPTS;
        if (!canRetry) {
          throw error;
        }
        console.warn(
          `[trailmate] duplicate login on attempt ${attempt}; waiting ${DUPLICATE_LOGIN_RETRY_DELAY_MS}ms`
        );
      }
    }
    if (!host) {
      throw new Error(lastFailure || 'spawn failed');
    }

    state.host = host;
    host.bot.on('end', (reason) => {
      console.log(`[trailmate] bot ended: ${reason}`);
      if (state.host === host) {
        cleanupHost(host);
        state.host = null;
        state.lastError = `disconnected: ${reason}`;
      }
    });
    host.bot.on('kicked', (reason) => {
      console.warn(`[trailmate] kicked: ${String(reason)}`);
    });
    return { ok: true, status: buildStatus(state) };
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const message = humanizeSpawnFailure(raw, {
      retriesExhausted: isDuplicateLoginError(raw)
    });
    state.lastError = message;
    console.error('[trailmate] spawn failed:', message);
    return { ok: false, error: message, status: buildStatus(state) };
  } finally {
    state.spawning = false;
  }
}

export async function despawnCompanion(
  state: ControlState
): Promise<{ ok: boolean; error?: string; status: ReturnType<typeof buildStatus> }> {
  if (state.spawning) {
    return { ok: false, error: 'spawn in progress', status: buildStatus(state) };
  }
  if (!state.host) {
    return { ok: true, status: buildStatus(state) };
  }

  const host = state.host;
  state.host = null;
  try {
    cleanupHost(host);
    try {
      host.bot.quit('trailmate despawn');
    } catch {
      /* ignore */
    }
    return { ok: true, status: buildStatus(state) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    state.lastError = message;
    return { ok: false, error: message, status: buildStatus(state) };
  }
}

function onlinePlayerNames(host: TrailmateHost): string[] {
  const bot = host.bot;
  return Object.keys(bot.players ?? {}).filter(name => isMinecraftPlayerName(name)
    && name.toLowerCase() !== bot.username.toLowerCase());
}

function resolveOnlinePlayer(host: TrailmateHost, name: unknown): string | undefined {
  if (isMinecraftPlayerName(name)) {
    return onlinePlayerNames(host).find(player => player.toLowerCase() === name.toLowerCase());
  }
}

export function buildStatus(state: ControlState) {
  const host = state.host;
  if (!host?.bot) {
    return {
      spawned: false,
      version: process.env.TRAILMATE_VERSION || 'dev',
      spawning: state.spawning,
      lastError: state.lastError,
      botName: process.env.BOT_NAME || 'Trailmate',
      waterActivity: waterActivityLog.status()
    };
  }

  const bot = host.bot;
  const entity = bot.entity;
  const companion = host.companion;
  const manager = companion?.manager || companion?.orchestrator;
  const items = collectInventory(bot);

  return {
    spawned: true,
    waterActivity: waterActivityLog.status(),
    version: process.env.TRAILMATE_VERSION || 'dev',
    spawning: state.spawning,
    lastError: state.lastError,
    botName: host.name || bot.username,
    username: bot.username,
    onlinePlayers: onlinePlayerNames(host),
    chatIngame: host.chat_ingame,
    health: bot.health ?? null,
    food: bot.food ?? null,
    oxygen: bot.oxygenLevel ?? null,
    movement: (bot as any)._trailmateMovementDiagnostics?.snapshot?.() ?? null,
    waterNavigation: companion?.ctx?.hazardEscape?.airStatus
      ?? manager?.followMode?._swim?.status ?? null,
    position: entity?.position
      ? {
          x: roundCoord(entity.position.x),
          y: roundCoord(entity.position.y),
          z: roundCoord(entity.position.z)
        }
      : null,
    dimension: (bot as any).game?.dimension ?? null,
    ownerName: companion?.ctx?.ownerName ?? null,
    preferredMode: manager?.getCurrentModeId?.() ?? null,
    activeFsm: manager?.getActiveFsmId?.() ?? null,
    fsm: manager?.describeFsm?.() ?? null,
    inventory: items,
    ...snapshotInventoryFill(bot),
    unsetMobs: listUnsetEncounters()
  };
}

export type ChatCommand = {
  id: string;
  kind: 'mode' | 'action';
  word: string;
  description: string;
};

/** The official chat words, so the dashboard can list and send them. */
export function listChatCommands(): ChatCommand[] {
  return [
    ...MODE_COMMANDS.map((def) => ({
      id: def.mode,
      kind: 'mode' as const,
      word: def.keywordsJa[0],
      description: def.description
    })),
    ...ACTION_COMMANDS.map((def) => ({
      id: def.action,
      kind: 'action' as const,
      word: def.keywordsJa[0],
      description: def.description
    }))
  ];
}

/**
 * Deliver the same chat word as a player would and acknowledge acceptance
 * without waiting for the reply or the inventory handover to finish.
 */
export async function runChatCommand(
  state: ControlState,
  id: string,
  player?: unknown
): Promise<{ ok: boolean; error?: string }> {
  const command = listChatCommands().find((entry) => entry.id === id);
  if (!command) return { ok: false, error: `unknown command: ${id}` };
  const host = state.host;
  const companion = host?.companion;
  const dialogue = companion?.dialogue;
  if (!host?.bot.entity || !dialogue || !companion.manager?.handlePlayerMessage) return { ok: false, error: '相棒がスポーンしていません' };
  if (dialogue.isActionBusy) return { ok: false, error: '相棒が受け渡し中です' };
  const online = onlinePlayerNames(host);
  const sender = player == null ? (online.length === 1 ? online[0] : undefined) : resolveOnlinePlayer(host, player);
  if (player != null && !sender) return { ok: false, error: '選んだプレイヤーが見つかりません。送信者を選び直してください。' };
  if (!sender && (id === 'follow' || id === 'give_all_items')) {
    return { ok: false, error: '送信者で対象のプレイヤーを選んでください。' };
  }
  return new Promise((resolve) => {
    const onAccepted = () => {
      if (host.chat_ingame) {
        host.bot.chat(sender ? `[管理画面・${sender}] ${command.word}` : `[管理画面] ${command.word}`);
      }
      recordChat(host, 'message', command.word, sender);
      resolve({ ok: true });
    };
    void companion.manager.handlePlayerMessage(sender || DASHBOARD_MEMORY, command.word, true, onAccepted)
      .then(() => resolve({ ok: false, error: '相棒は今この指示を受けられません。' }))
      .catch((error: unknown) => {
        console.error('[trailmate] dashboard command failed:', error);
        resolve({ ok: false, error: '指示を処理できませんでした。' });
      });
  });
}

/** Cheap to build, but rebuilt on every dashboard tab switch without this. */
const catalogCache = new Map<string, RetentionCatalog>();

/**
 * Item registry the retention catalog is built from.
 *
 * A spawned bot's own registry is the honest answer, because it is what the
 * keep decision will read. Without one the configured version is loaded
 * straight from `minecraft-data`, so the dashboard can offer the picker while
 * the companion is still parked.
 */
function retentionRegistry(state: ControlState): {
  registry: unknown;
  version: string | null;
} {
  const live = (state.host?.bot as { registry?: { version?: { minecraftVersion?: string } } })
    ?.registry;
  if (live?.version?.minecraftVersion) {
    return { registry: live, version: live.version.minecraftVersion };
  }
  const version = String(loadConfig().minecraft_version || '');
  try {
    return { registry: version ? minecraftData(version) : null, version: version || null };
  } catch {
    return { registry: null, version: version || null };
  }
}

/**
 * Candidate items the dashboard may offer, with their Japanese labels and the
 * bounds each category's total accepts.
 */
export function readRetentionCatalog(state: ControlState): RetentionCatalog {
  const { registry, version } = retentionRegistry(state);
  const live = Boolean(state.host?.bot);
  const cacheKey = `${live ? 'bot' : 'data'}:${version || 'unknown'}`;
  const cached = catalogCache.get(cacheKey);
  if (cached) return cached;

  const language = process.env.BOT_LANGUAGE || 'ja';
  const catalog = buildRetentionCatalog(registry as never, {
    version,
    itemLabel: itemDisplayNameJa,
    categoryLabel: (id: string) => tRetentionCategory(language, id)
  });
  catalogCache.set(cacheKey, catalog);
  return catalog;
}

/**
 * Hand a saved retention policy to a companion that is already in the world.
 *
 * Persisting it is the dashboard's job — it owns the only writable mount of
 * `config.json`. This route exists so the change does not have to wait for a
 * despawn / respawn cycle to take effect.
 */
export function applyRetention(
  state: ControlState,
  body: unknown
): { ok: true; applied: boolean; retention: ReturnType<typeof resolveRetentionPolicy> } {
  const raw = (body ?? {}) as { retention?: unknown };
  const retention = resolveRetentionPolicy({ retention: raw.retention ?? body });
  const applied = applyRetentionConfig(
    state.host?.companion as Parameters<typeof applyRetentionConfig>[0],
    retention
  );
  return { ok: true, applied, retention };
}

function collectInventory(
  bot: TrailmateHost['bot']
): Array<{ name: string; displayName: string; count: number }> {
  try {
    const raw = bot.inventory?.items?.() || [];
    const merged = new Map<string, number>();
    for (const item of raw) {
      const name = String(item?.name || 'unknown');
      const count = Number(item?.count) || 0;
      merged.set(name, (merged.get(name) || 0) + count);
    }
    return [...merged.entries()]
      .map(([name, count]) => ({
        name,
        displayName: itemDisplayNameJa(name),
        count
      }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName, 'ja'));
  } catch {
    return [];
  }
}

function cleanupHost(host: TrailmateHost): void {
  host.waterActivity?.close();
  try {
    host.reflexes?.flushLearning?.();
  } catch {
    /* ignore */
  }
  try {
    if (host.companion?._interval) {
      clearInterval(host.companion._interval);
      host.companion._interval = null;
    }
  } catch {
    /* ignore */
  }
}

function roundCoord(value: number): number {
  return Math.round(value * 10) / 10;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readJson(request: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > 1_000_000) throw new Error('request too large');
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function json(response: http.ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  });
  response.end(JSON.stringify(value));
}
