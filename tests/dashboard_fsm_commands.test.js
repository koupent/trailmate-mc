import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import { layoutNodes, renderFsmSvg } from '../dashboard/public/fsmGraph.js';
import { bundledFsmStates, stateLabel, stateNote } from '../dashboard/public/fsmLabels.js';
import { renderBtTree } from '../dashboard/public/btTree.js';
import { CompanionOrchestrator } from '../src/companion/stateMachine/CompanionOrchestrator.js';
import { CompanionDialogue } from '../src/companion/CompanionDialogue.js';
import {
  buildStatus,
  createControlState,
  listChatCommands,
  runChatCommand,
  startControlServer
} from '../src/runtime/controlServer.ts';

it('sends dashboard conversation with a world mention and sends slash commands as typed', async (t) => {
  const state = createControlState();
  const sent = [];
  const conversations = [];
  state.host = {
    bot: { username: 'MameCollie', entity: {}, chat: (text) => sent.push(text) },
    chat_ingame: true,
    chatEntries: [],
    companion: { manager: { handlePlayerMessage: async (...message) => {
      conversations.push(message);
      return true;
    } } }
  };
  const server = startControlServer(state, { port: 0 });
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/chat`;
  const post = (kind, text) => fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind, text })
  });

  assert.equal((await post('message', '今どう？')).status, 200);
  assert.equal((await post('command', '/time query daytime')).status, 200);
  assert.equal((await post('command', '/help\n/tp Alex 0 64 0')).status, 400);
  assert.equal((await post('message', '/help')).status, 400);
  assert.deepEqual(sent, ['[管理画面] @MameCollie 今どう？', '/time query daytime']);
  assert.deepEqual(conversations, [['管理画面', '@MameCollie 今どう？', true]]);
  assert.deepEqual((await (await fetch(url)).json()).entries.map(({ kind, text }) => [kind, text]), [
    ['message', '今どう？'], ['command', '/time query daytime']
  ]);
});

const text = { label: (id) => id, note: () => '' };

describe('dashboard state machine diagram', () => {
  it('draws every reported state and one arrow per state pair', () => {
    const svg = renderFsmSvg(
      {
        active: 'normal',
        states: ['normal', 'duty', 'combat'],
        transitions: [
          { name: 'normal_to_duty', from: 'normal', to: 'duty' },
          { name: 'combat_to_duty', from: 'combat', to: 'duty' },
          { name: 'combat_to_safety_duty', from: 'combat', to: 'duty' }
        ],
        trees: { normal: { label: 'root', kind: 'action', status: null } }
      },
      { ...text, selected: 'duty' }
    );
    assert.equal(svg.match(/class="fsm-node/g).length, 3);
    assert.equal(svg.match(/<path class="fsm-edge/g).length, 2);
    assert.match(svg, /class="fsm-node is-active" data-state="normal"/);
    assert.match(svg, /class="fsm-node is-selected" data-state="duty"/);
    assert.match(svg, /fsm-edge is-out/);
    assert.equal(svg.match(/class="fsm-bt"/g).length, 1, 'only states with a tree get the BT mark');
  });

  it('puts safety states in a row with the "from any state" marker', () => {
    const svg = renderFsmSvg(
      {
        active: 'hazard_escape',
        states: ['hazard_escape', 'normal', 'combat'],
        safetyStates: ['hazard_escape'],
        transitions: [
          { name: 'any_to_hazard_escape', from: 'any', to: 'hazard_escape' },
          { name: 'hazard_escape_to_normal', from: 'hazard_escape', to: 'normal' },
          { name: 'normal_to_combat', from: 'normal', to: 'combat' }
        ]
      },
      text
    );
    assert.match(svg, /class="fsm-any"/);
    assert.match(svg, /class="fsm-node is-safety is-active" data-state="hazard_escape"/);
    assert.equal(svg.match(/<path class="fsm-edge/g).length, 3);
  });

  it('follows a state that the diagram has never heard of', () => {
    const states = ['normal', 'combat', 'duty', 'passage_transit', 'mining'];
    assert.equal(layoutNodes(states).size, 5);
    const svg = renderFsmSvg(
      {
        active: 'mining',
        states,
        transitions: [{ name: 'normal_to_mining', from: 'normal', to: 'mining' }]
      },
      text
    );
    assert.match(svg, />mining</);
  });

  it('draws Japanese labels and keeps transition ids out of the picture', () => {
    const bundle = JSON.parse(fs.readFileSync(new URL('../locales/ja.json', import.meta.url), 'utf8'));
    const fsmStates = bundle.fsm_states;
    assert.deepEqual(bundledFsmStates, fsmStates);
    const label = (id) => stateLabel(fsmStates, id);
    const note = (id) => stateNote(fsmStates, { preferredMode: 'follow' }, id);
    assert.equal(label('combat'), '戦闘');
    assert.equal(label('not_a_state'), 'not_a_state');
    assert.equal(note('normal'), '追従モードの動き');
    assert.equal(note('not_a_state'), 'not_a_state');
    const svg = renderFsmSvg(
      {
        active: 'normal',
        states: ['normal', 'combat'],
        transitions: [{ name: 'normal_to_combat', from: 'normal', to: 'combat' }],
        trees: { normal: { label: 'root', kind: 'action', status: null } }
      },
      { label, note }
    );
    assert.match(svg, />平常</);
    assert.match(svg, />戦闘</);
    assert.match(svg, />内</);
    assert.match(svg, /data-state="normal"/);
    assert.match(svg, /<title>平常<\/title>/);
    assert.doesNotMatch(svg, /normal_to_combat/);
    assert.doesNotMatch(svg, /<title>normal<\/title>/);
  });

  it('marks the transition that just happened', () => {
    const fsm = {
      active: 'combat',
      states: ['normal', 'combat'],
      transitions: [{ name: 'normal_to_combat', from: 'normal', to: 'combat' }],
      history: [{ kind: 'state', name: 'normal_to_combat', from: 'normal', to: 'combat', at: 1000 }]
    };
    assert.match(renderFsmSvg(fsm, { ...text, now: 2000 }), /is-recent/);
    assert.doesNotMatch(renderFsmSvg(fsm, { ...text, now: 60000 }), /is-recent/);
  });
});

describe('dashboard behavior tree panel', () => {
  const tree = {
    label: 'モードで分岐',
    kind: 'selector',
    status: 'success',
    children: [
      { label: '追従モード時の動作', kind: 'sequence', status: 'failure', mode: 'follow', children: [] },
      { label: '待機モード時の動作', kind: 'sequence', status: 'success', mode: 'wait' },
      { label: '<未評価>', kind: 'action', status: null }
    ]
  };

  it('shows this tick\'s results only for the live state', () => {
    const live = renderBtTree(tree, { live: true, mode: 'wait' });
    assert.match(live, /bt-node bt-sequence is-success is-mode-branch is-current-mode/);
    assert.match(live, /bt-node bt-sequence is-failure is-mode-branch"/);
    assert.match(live, /bt-node bt-action is-skipped/);
    assert.match(live, /&lt;未評価&gt;/);

    const idle = renderBtTree(tree, { live: false, mode: 'wait' });
    assert.doesNotMatch(idle, /is-success|is-failure|bt-mark/);
  });
});

describe('orchestrator describes its live machine', () => {
  it('keeps modes out of the states and records a switch in the timeline', async () => {
    const ctx = { bot: {}, config: {}, movement: { stop() {} } };
    const orchestrator = new CompanionOrchestrator(ctx, {}, [{ name: 'recovery' }]);
    assert.equal(await orchestrator.switchMode('wait'), true);
    orchestrator._applyTransitions();

    const fsm = orchestrator.describeFsm();
    assert.equal(fsm.active, 'normal');
    assert.equal(fsm.preferredMode, 'wait');
    assert.deepEqual(fsm.modes, ['follow', 'wait']);
    assert.deepEqual([...fsm.states].sort(), [
      'boat_passenger',
      'combat',
      'death_recovery',
      'hazard_escape',
      'item_transfer',
      'loot',
      'normal',
      'passage_transit',
      'planting',
      'stuck_recovery'
    ]);
    assert.deepEqual(fsm.safetyStates, ['hazard_escape', 'boat_passenger', 'item_transfer']);
    assert.ok(
      fsm.transitions.every(
        (t) => (t.from === 'any' || fsm.states.includes(t.from)) && fsm.states.includes(t.to)
      )
    );
    assert.ok(fsm.transitions.some((t) => t.from === 'any' && t.to === 'hazard_escape'));
    assert.deepEqual(fsm.duties, [{ name: 'recovery', pending: false }]);
    assert.deepEqual(Object.keys(fsm.trees).sort(), [...fsm.states].sort());
    assert.equal(fsm.trees.normal.mode, 'wait', 'normal shows only the selected mode');
    assert.equal(fsm.history.length, 1);
    assert.equal(fsm.history[0].kind, 'mode');
    assert.equal(fsm.history[0].from, 'follow');
    assert.equal(fsm.history[0].to, 'wait');
  });
});

describe('dashboard chat commands', () => {
  it('lists the official chat words', () => {
    assert.deepEqual(
      listChatCommands().map((command) => [command.id, command.kind, command.word]),
      [
        ['wait', 'mode', '待機'],
        ['follow', 'mode', '追従'],
        ['give_all_items', 'action', '全回収'],
        ['set_spawnpoint', 'action', '拠点']
      ]
    );
  });

  it('accepts dashboard commands through game chat handling and switches to the selected player', async (t) => {
    const state = createControlState();
    const sent = [];
    const bot = { username: 'Bot', entity: {}, players: { Alex: {}, Steve: {} }, chat: text => sent.push(text) };
    const ctx = { bot, config: {}, movement: { stop() {} }, ownerName: null };
    const host = state.host = { bot, chat_ingame: true, chatEntries: [], companion: { ctx } };
    const manager = host.companion.manager = new CompanionOrchestrator(ctx, host, []);
    const dialogue = host.companion.dialogue = new CompanionDialogue(host, manager);
    t.mock.method(dialogue, '_speakOutcome', async () => true);
    t.mock.method(dialogue, '_buildSnapshot', () => ({}));
    const action = t.mock.method(dialogue, '_applyAction', async () => {});
    const server = startControlServer(state, { host: '127.0.0.1', port: 0 });
    if (!server.listening) await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const run = (id, player) => fetch(`http://127.0.0.1:${server.address().port}/command`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, player })
    });
    await manager.handlePlayerMessage('Alex', '追従して', true);
    assert.equal(ctx.ownerName, 'Alex');
    assert.equal((await run('follow')).status, 409);
    assert.equal((await run('follow', 'Absent')).status, 409);
    assert.equal((await run('follow', 'steve')).status, 200);
    assert.equal(ctx.ownerName, 'Steve');
    assert.equal(await manager.handlePlayerMessage('Alex', '追従ってどうするの？', true), false);
    assert.equal(ctx.ownerName, 'Steve');
    assert.equal((await run('give_all_items', 'Steve')).status, 200);
    assert.equal(action.mock.calls[0].arguments[0].owner, 'Steve');
    assert.equal((await run('set_spawnpoint')).status, 200);
    assert.equal(action.mock.calls[1].arguments[0].action, 'set_spawnpoint');
    assert.equal((await run('wait')).status, 200);
    assert.equal(manager.getCurrentModeId(), 'wait');
    assert.equal((await run('explode')).status, 409);
    assert.deepEqual(sent, ['[管理画面・Steve] 追従', '[管理画面・Steve] 全回収', '[管理画面] 拠点', '[管理画面] 待機']);
  });

  it('refuses while parked or while a hand-over is running', async () => {
    assert.equal((await runChatCommand(createControlState(), 'wait')).ok, false);
    const state = createControlState();
    state.host = /** @type {any} */ ({
      bot: { entity: {} },
      companion: { ctx: {}, dialogue: { isActionBusy: true }, manager: { handlePlayerMessage: async () => true } }
    });
    assert.equal((await runChatCommand(state, 'follow')).ok, false);
  });

  it('status carries the machine description', () => {
    const state = createControlState();
    state.host = /** @type {any} */ ({
      bot: { username: 'bot', entity: null, inventory: { items: () => [] } },
      companion: { ctx: {}, manager: { describeFsm: () => ({ active: 'normal' }) } }
    });
    assert.deepEqual(buildStatus(state).fsm, { active: 'normal' });
  });
});
