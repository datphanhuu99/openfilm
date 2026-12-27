import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { createRoster, readChoices } from './agent-roster.mjs';
import { BRIDGE_FILE, RESULT_MAX, agentFrom, clipResult, openClaudeBridge, readBridgeFile, releaseFrom, startClaudeBridge } from './claude-bridge.mjs';
import { NOT_RUNNING, callTool, findBridge, handleLine, handleMessage } from '../scripts/claude-mcp.mjs';

const PROJECTS = [{ id: 'p1', name: 'p2psender', path: '/home/x/Videos/OpenFilm/p2psender-intro' }, { id: 'p2', name: 'Other', path: '/home/x/Other' }];

async function door(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'openfilm-bridge-'));
  const calls = { open: [], poke: [] };
  const bridge = await startClaudeBridge({
    dir, projects: async () => PROJECTS, open: (id) => calls.open.push(id), poke: (id) => calls.poke.push(id), ...options,
  });
  const api = async (path, { method = 'GET', body, token = bridge.token } = {}) => {
    const res = await fetch(`http://127.0.0.1:${bridge.port}${path}`, {
      method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  };
  return { dir, bridge, api, calls };
}

test('a request with no token or the wrong one is refused', async () => {
  const { bridge, api } = await door();
  try {
    assert.equal((await api('/status', { token: '' })).status, 401);
    assert.equal((await api('/status', { token: 'wrong' })).status, 401);
    assert.equal((await api('/prompt', { method: 'POST', token: 'wrong', body: { project: 'p2psender', text: 'hi' } })).status, 401);
    assert.equal((await api('/status')).status, 200);
  } finally { bridge.close(); }
});

test('the address is kept private while the door is open, and goes when it closes', async () => {
  const { dir, bridge } = await door();
  const file = join(dir, BRIDGE_FILE);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readBridgeFile(dir), { port: bridge.port, token: bridge.token, pid: process.pid });
  bridge.close();
  assert.equal(existsSync(file), false);
  assert.equal(readBridgeFile(dir), null);
});

test('a prompt reaches the project\'s chat, which runs it and tells how it went', async () => {
  const { bridge, api, calls } = await door();
  try {
    const sent = await api('/prompt', { method: 'POST', body: { project: 'P2PSender', text: 'make a video' } });
    assert.equal(sent.status, 202);
    assert.deepEqual(calls.open, ['p1']);
    assert.ok(calls.poke.includes('p1'));
    const { turnId } = sent.body;
    assert.equal((await api(`/status?turnId=${turnId}`)).body.state, 'queued');
    const [command] = bridge.take('p1');
    assert.deepEqual(command, { type: 'prompt', turnId, text: 'make a video', agent: 'antigravity' });
    assert.deepEqual(bridge.take('p1'), [], 'taken once');
    assert.equal((await api(`/status?turnId=${turnId}`)).body.state, 'running');
    /* a chat of another project cannot report it */
    assert.equal(bridge.report('p2', { turnId, state: 'done', result: 'x' }), false);
    const waiting = api(`/result?turnId=${turnId}&wait=5`);
    setTimeout(() => bridge.report('p1', { turnId, state: 'done', result: 'Made it.' }), 30);
    const result = await waiting;
    assert.equal(result.body.state, 'done');
    assert.equal(result.body.result, 'Made it.');
    assert.equal(result.body.truncated, false);
  } finally { bridge.close(); }
});

test('another agent can be named', async () => {
  const { bridge, api } = await door();
  try {
    await api('/prompt', { method: 'POST', body: { project: 'p1', text: 'hi', agent: 'codex' } });
    assert.equal(bridge.take('p1')[0].agent, 'codex');
  } finally { bridge.close(); }
});

test('a project that does not exist is an error naming the ones that do', async () => {
  const { bridge, api, calls } = await door();
  try {
    const r = await api('/prompt', { method: 'POST', body: { project: 'nope', text: 'hi' } });
    assert.equal(r.status, 404);
    assert.deepEqual(r.body.projects, ['p2psender', 'Other']);
    assert.deepEqual(calls.open, []);
    assert.equal((await api('/prompt', { method: 'POST', body: { project: 'p1', text: '  ' } })).status, 400);
  } finally { bridge.close(); }
});

test('a project whose agent is busy takes no second message', async () => {
  const { bridge, api } = await door();
  try {
    const first = await api('/prompt', { method: 'POST', body: { project: 'p1', text: 'one' } });
    const second = await api('/prompt', { method: 'POST', body: { project: 'p1', text: 'two' } });
    assert.equal(second.status, 409);
    assert.equal(second.body.turnId, first.body.turnId);
    assert.equal((await api('/prompt', { method: 'POST', body: { project: 'p2', text: 'other project' } })).status, 202);
    /* free again once the turn ends */
    bridge.take('p1');
    bridge.report('p1', { turnId: first.body.turnId, state: 'done', result: 'ok' });
    assert.equal((await api('/prompt', { method: 'POST', body: { project: 'p1', text: 'three' } })).status, 202);
  } finally { bridge.close(); }
});

test('a turn cancelled while it runs is stopped in the chat and ends as cancelled', async () => {
  const { bridge, api } = await door({ cancelMs: 40 });
  try {
    const { body: { turnId } } = await api('/prompt', { method: 'POST', body: { project: 'p1', text: 'long' } });
    bridge.take('p1');
    const cancelled = await api('/cancel', { method: 'POST', body: { turnId } });
    assert.equal(cancelled.body.state, 'cancelled');
    assert.equal(cancelled.body.reason, 'claude');
    assert.deepEqual(bridge.take('p1'), [{ type: 'cancel', turnId }]);
    /* what the chat says afterwards changes nothing */
    assert.equal(bridge.report('p1', { turnId, state: 'done', result: 'late' }), false);
    assert.equal((await api(`/result?turnId=${turnId}`)).body.state, 'cancelled');
    assert.equal((await api('/cancel', { method: 'POST', body: { turnId: 'nope' } })).status, 404);
  } finally { bridge.close(); }
});

test('a cancel waits for the chat to say the agent stopped, then ends as cancelled by claude with what it had', async () => {
  const { bridge, api } = await door({ cancelMs: 3000 });
  try {
    const turnId = await running(api, bridge);
    const pending = api('/cancel', { method: 'POST', body: { turnId } });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal((await api(`/status?turnId=${turnId}`)).body.state, 'running', 'not settled before the chat confirms');
    bridge.report('p1', { turnId, state: 'cancelled', reason: 'user_stopped', partial: 'had this' });
    const r = (await pending).body;
    assert.deepEqual([r.state, r.reason, r.partial], ['cancelled', 'claude', 'had this']);
  } finally { bridge.close(); }
});

test('a project given as an absolute folder not yet in the list is opened as one', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'of-fresh-'));
  const added = [];
  const { bridge, api } = await door({ addProject: async (path) => { added.push(path); return { id: 'p9', name: 'Fresh', path }; } });
  try {
    const r = await api('/prompt', { method: 'POST', body: { project: folder, text: 'hi' } });
    assert.equal(r.status, 202);
    assert.deepEqual(added, [realpathSync(folder)]);
    assert.equal(r.body.project, 'Fresh');
    const none = await api('/prompt', { method: 'POST', body: { project: 'nothing', text: 'hi' } });
    assert.equal(none.status, 404);
    assert.match(none.body.error, /absolute path/);
    assert.equal(added.length, 1, 'a name is not opened');
  } finally { bridge.close(); }
});

test('a folder that is missing or is a file is refused, and nothing is created', async () => {
  const base = mkdtempSync(join(tmpdir(), 'of-miss-'));
  const missing = join(base, 'nope');
  const file = join(base, 'f.txt');
  writeFileSync(file, 'x');
  const added = [];
  const { bridge, api } = await door({ addProject: async (path) => { added.push(path); mkdirSync(path, { recursive: true }); return { id: 'p9', name: 'X', path }; } });
  try {
    const m = await api('/prompt', { method: 'POST', body: { project: missing, text: 'hi' } });
    assert.equal(m.status, 400);
    assert.equal(existsSync(missing), false);
    const f = await api('/prompt', { method: 'POST', body: { project: file, text: 'hi' } });
    assert.equal(f.status, 400);
    assert.match(f.body.error, /not a folder/);
    assert.deepEqual(added, []);
  } finally { bridge.close(); }
});

test('a prompt that is refused (busy, unknown agent) does not open the folder', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'of-refuse-'));
  const added = [];
  const { bridge, api } = await door({
    useAgent: (id) => (id === 'nobody' ? 'unknown agent "nobody"' : null),
    addProject: async (path) => { added.push(path); return { id: 'p9', name: 'X', path }; },
  });
  try {
    const r = await api('/prompt', { method: 'POST', body: { project: folder, text: 'hi', agent: 'nobody' } });
    assert.equal(r.status, 400);
    assert.deepEqual(added, []);
  } finally { bridge.close(); }
});

test('a folder with a trailing slash, .. or a symlink finds the same project', async () => {
  const base = mkdtempSync(join(tmpdir(), 'of-norm-'));
  const real = join(base, 'proj');
  mkdirSync(real);
  mkdirSync(join(base, 'other'));
  symlinkSync(real, join(base, 'link'));
  const rp = realpathSync(real);
  const added = [];
  const { bridge, api } = await door({
    projects: async () => [{ id: 'q1', name: 'proj', path: rp }],
    addProject: async (path) => { added.push(path); return null; },
  });
  try {
    for (const form of [`${real}/`, join(base, 'other', '..', 'proj'), join(base, 'link')]) {
      const r = await api('/prompt', { method: 'POST', body: { project: form, text: 'hi' } });
      assert.equal(r.status, 202, form);
      assert.equal(r.body.project, 'proj');
      bridge.take('q1');
      bridge.report('q1', { turnId: r.body.turnId, state: 'done', result: 'ok' });
    }
    assert.deepEqual(added, []);
  } finally { bridge.close(); }
});

test('the agent lent for a turn is given back when the turn ends', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-lend2-'));
  const r = createRoster({
    dataDir: dir, localAgents: async () => [], openSignIn: async () => ({ ok: true }), closeSessions() {},
    seal: (t) => Buffer.from(t), unseal: (d) => d.toString(), onChange() {},
  });
  r.setShown('kimi', false);
  const before = readFileSync(join(dir, 'agents.json'), 'utf8');
  const { bridge, api } = await door({ useAgent: agentFrom(r), releaseAgent: releaseFrom(r) });
  try {
    const { body: { turnId } } = await api('/prompt', { method: 'POST', body: { project: 'p1', text: 'x', agent: 'kimi' } });
    assert.equal(r.list().find((a) => a.id === 'kimi').shown, true);
    bridge.take('p1');
    bridge.report('p1', { turnId, state: 'done', result: 'ok' });
    assert.equal(r.list().find((a) => a.id === 'kimi').shown, false, 'hidden again');
    assert.equal(readFileSync(join(dir, 'agents.json'), 'utf8'), before);
    /* the person turned it on meanwhile: it stays on */
    const { body: { turnId: t2 } } = await api('/prompt', { method: 'POST', body: { project: 'p1', text: 'y', agent: 'kimi' } });
    r.setShown('kimi', true);
    bridge.take('p1');
    bridge.report('p1', { turnId: t2, state: 'done', result: 'ok' });
    assert.equal(r.list().find((a) => a.id === 'kimi').shown, true);
  } finally { bridge.close(); }
});

test('an agent the person disconnected is refused, not lent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-disc-'));
  const r = createRoster({
    dataDir: dir, localAgents: async () => [], openSignIn: async () => ({ ok: true }), closeSessions() {},
    seal: (t) => Buffer.from(t), unseal: (d) => d.toString(), onChange() {},
  });
  r.setShown('kimi', false);
  r.disconnect('kimi');
  assert.match(String(agentFrom(r)('kimi')), /disconnected/);
  assert.equal(r.list().find((a) => a.id === 'kimi').shown, false);
});

test('a cancel the chat never confirms leaves the project "maybe running" until the chat reports or the time passes', async () => {
  const { bridge, api } = await door({ cancelMs: 40, maybeMs: 300 });
  try {
    const turnId = await running(api, bridge);
    const c = await api('/cancel', { method: 'POST', body: { turnId } });
    assert.deepEqual([c.body.state, c.body.reason], ['cancelled', 'claude']);
    const again = await api('/prompt', { method: 'POST', body: { project: 'p1', text: 'next' } });
    assert.equal(again.status, 409);
    assert.match(again.body.error, /may still be working/);
    /* the chat finally says it stopped: free */
    bridge.report('p1', { turnId, state: 'cancelled' });
    assert.equal((await api('/prompt', { method: 'POST', body: { project: 'p1', text: 'next' } })).status, 202);
  } finally { bridge.close(); }
  const second = await door({ cancelMs: 40, maybeMs: 150 });
  try {
    const turnId = await running(second.api, second.bridge);
    await second.api('/cancel', { method: 'POST', body: { turnId } });
    assert.equal((await second.api('/prompt', { method: 'POST', body: { project: 'p1', text: 'n' } })).status, 409);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal((await second.api('/prompt', { method: 'POST', body: { project: 'p1', text: 'n' } })).status, 202, 'time passed');
  } finally { second.bridge.close(); }
});

test('a turn cancelled before its chat took it is never sent', async () => {
  const { bridge, api } = await door();
  try {
    const { body: { turnId } } = await api('/prompt', { method: 'POST', body: { project: 'p1', text: 'x' } });
    await api('/cancel', { method: 'POST', body: { turnId } });
    assert.deepEqual(bridge.take('p1'), []);
  } finally { bridge.close(); }
});

test('a prompt its chat never takes ends as an error', async () => {
  const { bridge, api } = await door({ takeMs: 40 });
  try {
    const { body: { turnId } } = await api('/prompt', { method: 'POST', body: { project: 'p1', text: 'x' } });
    const r = await api(`/result?turnId=${turnId}&wait=5`);
    assert.equal(r.body.state, 'error');
    assert.match(r.body.error, /did not take/);
    assert.deepEqual(bridge.take('p1'), []);
  } finally { bridge.close(); }
});

test('a long reply is cut', async () => {
  const { bridge, api } = await door();
  try {
    const { body: { turnId } } = await api('/prompt', { method: 'POST', body: { project: 'p1', text: 'x' } });
    bridge.take('p1');
    bridge.report('p1', { turnId, state: 'done', result: 'a'.repeat(RESULT_MAX * 3) });
    const r = (await api(`/result?turnId=${turnId}`)).body;
    assert.equal(r.result.length, RESULT_MAX);
    assert.equal(r.truncated, true);
    assert.deepEqual(clipResult('short'), { text: 'short', truncated: false });
  } finally { bridge.close(); }
});

test('an agent that fails ends the turn with why', async () => {
  const { bridge, api } = await door();
  try {
    const { body: { turnId } } = await api('/prompt', { method: 'POST', body: { project: 'p1', text: 'x' } });
    bridge.take('p1');
    bridge.report('p1', { turnId, state: 'error', error: 'not signed in' });
    const r = (await api(`/status?turnId=${turnId}`)).body;
    assert.deepEqual([r.state, r.error], ['error', 'not signed in']);
  } finally { bridge.close(); }
});

test('the MCP server says to open OpenFilm when the app is not running', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'openfilm-mcp-'));
  assert.equal(findBridge({ OPENFILM_BRIDGE_DIR: dir }), null);
  const none = await callTool('film_status', {}, { find: () => null });
  assert.equal(none.isError, true);
  assert.equal(none.content[0].text, NOT_RUNNING);
});

test('the app quitting mid-turn: the token file is gone and the tools say so', async () => {
  const { dir, bridge, api } = await door();
  const env = { OPENFILM_BRIDGE_DIR: dir };
  const { body: { turnId } } = await api('/prompt', { method: 'POST', body: { project: 'p1', text: 'x' } });
  assert.ok(findBridge(env));
  const live = await callTool('film_status', { turnId }, { find: () => findBridge(env) });
  assert.equal(JSON.parse(live.content[0].text).state, 'queued');
  bridge.close();
  assert.equal(findBridge(env), null);
  const gone = await callTool('film_result', { turnId, wait: 1 }, { find: () => findBridge(env) });
  assert.equal(gone.isError, true);
  assert.equal(gone.content[0].text, NOT_RUNNING);
  /* a file left behind by a crash: the door does not answer */
  writeFileSync(join(dir, BRIDGE_FILE), JSON.stringify({ port: bridge.port, token: 't', pid: process.pid }));
  const stale = await callTool('film_result', { turnId }, { find: () => findBridge(env) });
  assert.equal(stale.content[0].text, NOT_RUNNING);
});

test('the MCP tools reach the door', async () => {
  const { dir, bridge } = await door();
  try {
    const find = () => findBridge({ OPENFILM_BRIDGE_DIR: dir });
    const sent = await callTool('film_prompt', { project: 'p1', text: 'hi' }, { find });
    const { turnId } = JSON.parse(sent.content[0].text);
    assert.ok(turnId);
    const missing = await callTool('film_prompt', { project: 'zzz', text: 'hi' }, { find });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /no project "zzz".*p2psender/);
    const stopped = await callTool('film_cancel', { turnId }, { find });
    assert.equal(JSON.parse(stopped.content[0].text).state, 'cancelled');
    const list = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.deepEqual(list.result.tools.map((t) => t.name), ['film_prompt', 'film_status', 'film_result', 'film_cancel']);
    assert.equal(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  } finally { bridge.close(); }
});

async function running(api, bridge, project = 'p1') {
  const { body: { turnId } } = await api('/prompt', { method: 'POST', body: { project, text: 'x' } });
  bridge.take(project);
  return turnId;
}

test('a turn the person stopped in the app says so, with what the agent had said', async () => {
  const { bridge, api } = await door();
  try {
    const turnId = await running(api, bridge);
    bridge.report('p1', { turnId, state: 'cancelled', partial: `${'a'.repeat(900)}END` });
    const r = (await api(`/result?turnId=${turnId}`)).body;
    assert.deepEqual([r.state, r.reason], ['cancelled', 'user_stopped']);
    assert.equal(r.partial.length, 500);
    assert.ok(r.partial.endsWith('END'));
  } finally { bridge.close(); }
});

test('a turn the person wrote over says so, with what they wrote', async () => {
  const { bridge, api } = await door();
  try {
    const turnId = await running(api, bridge);
    bridge.report('p1', { turnId, state: 'cancelled', reason: 'user_steered', steeredBy: 'no, make it blue', partial: 'working' });
    const r = (await api(`/status?turnId=${turnId}`)).body;
    assert.deepEqual([r.state, r.reason, r.steeredBy, r.partial], ['cancelled', 'user_steered', 'no, make it blue', 'working']);
  } finally { bridge.close(); }
});

test('the list of turns has no replies in it', async () => {
  const { bridge, api } = await door();
  try {
    const turnId = await running(api, bridge);
    bridge.report('p1', { turnId, state: 'done', result: 'a long reply' });
    const { turns } = (await api('/status')).body;
    assert.deepEqual(turns, [{ turnId, project: 'p2psender', state: 'done' }]);
  } finally { bridge.close(); }
});

test('a cancel for a turn whose page is closed does not say it was cancelled', async () => {
  const { bridge, api } = await door({ poke: () => false });
  try {
    const turnId = await running(api, bridge);
    const r = (await api('/cancel', { method: 'POST', body: { turnId } })).body;
    assert.equal(r.state, 'error');
    assert.equal(r.reason, 'chat_closed');
    assert.deepEqual(bridge.take('p1'), []);
  } finally { bridge.close(); }
});

test('the app quitting before the door has opened leaves no file behind', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'openfilm-bridge-'));
  const early = openClaudeBridge({ dir, projects: async () => PROJECTS, open() {}, poke() {} });
  early.close();
  await early.ready;
  assert.equal(existsSync(join(dir, BRIDGE_FILE)), false);
  const late = openClaudeBridge({ dir, projects: async () => PROJECTS, open() {}, poke() {} });
  await late.ready;
  assert.ok(existsSync(join(dir, BRIDGE_FILE)));
  late.close();
  assert.equal(existsSync(join(dir, BRIDGE_FILE)), false);
});

test('the MCP server answers what it cannot read, in English', async () => {
  assert.match(NOT_RUNNING, /^[\x20-\x7e]+$/);
  assert.equal((await handleLine('{not json')).error.code, -32700);
  assert.equal((await handleLine('[{"jsonrpc":"2.0","id":1,"method":"ping"}]')).error.code, -32600);
  assert.equal((await handleLine('"text"')).error.code, -32600);
  assert.deepEqual((await handleLine('{"jsonrpc":"2.0","id":2,"method":"ping"}')).result, {});
});

test('the agent a prompt names is made one of the app\'s, or refused when it is none', async () => {
  const used = [];
  const { bridge, api } = await door({ useAgent: (id) => { used.push(id); return id === 'nobody' ? 'unknown agent "nobody"' : null; } });
  try {
    assert.equal((await api('/prompt', { method: 'POST', body: { project: 'p1', text: 'hi' } })).status, 202);
    assert.deepEqual(used, ['antigravity']);
    const refused = await api('/prompt', { method: 'POST', body: { project: 'p2', text: 'hi', agent: 'nobody' } });
    assert.equal(refused.status, 400);
    assert.match(refused.body.error, /unknown agent/);
    assert.deepEqual(bridge.take('p2'), []);
  } finally { bridge.close(); }
});

test('an agent of a turn from the door is lent for the run: the person\'s agents.json does not change', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-lend-'));
  const r = createRoster({
    dataDir: dir, localAgents: async () => [], openSignIn: async () => ({ ok: true }), closeSessions() {},
    seal: (t) => Buffer.from(t), unseal: (d) => d.toString(), onChange() {},
  });
  r.setShown('kimi', false);
  const file = join(dir, 'agents.json');
  const before = readFileSync(file, 'utf8');
  const use = agentFrom(r);
  assert.equal(use('kimi'), null);
  assert.equal(r.list().find((a) => a.id === 'kimi').shown, true, 'on for this run');
  assert.equal(readFileSync(file, 'utf8'), before, 'the person\'s choice is not written');
  assert.equal(readChoices(dir).shown.kimi, false);
  assert.equal(use('nobody'), 'unknown agent "nobody"');
  r.setShown('kimi', false);
  assert.equal(r.list().find((a) => a.id === 'kimi').shown, false, 'switched off by the person: off');
});

test('the agent of a turn while the roster is not made yet is "not ready", not "unknown"', () => {
  assert.equal(agentFrom(null)('kimi'), 'agents not ready yet');
});
