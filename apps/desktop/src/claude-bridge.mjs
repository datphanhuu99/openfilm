/**
 * The door Claude Code (or any tool on this machine) gives work through: a small HTTP server on 127.0.0.1, on a
 * random port, behind a random token. `{ port, token, pid }` is kept in a file of the app's data folder (0600) for as
 * long as the door is open, which is how scripts/claude-mcp.mjs finds it.
 *
 * It starts nothing itself. A prompt is queued for the page of the project; that page (the chat) takes it and runs it as
 * any message of the person's, in the conversation open there (App.tsx `useClaudeBridge`), and says how the turn goes.
 * So the person sees, steers and stops it in the chat; the door only keeps the account of the turns for who asked.
 *
 * Routes (all need `Authorization: Bearer <token>`):
 *   POST /prompt  { project, text, agent? }  → 202 { turnId }
 *   GET  /status[?turnId=]                   → one turn, or the turns so far (without their replies)
 *   GET  /result?turnId=[&wait=seconds]      → the turn, waiting up to `wait` for it to end
 *   POST /cancel  { turnId }                 → the turn, stopped
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isAbsolute, join } from 'node:path';

/** The file the door's address is kept in, in the app's data folder. */
export const BRIDGE_FILE = 'claude-bridge.json';
/** The longest reply kept for `result`: the rest stays in the chat. */
export const RESULT_MAX = 2000;
/** The agent a prompt goes to when it names none. */
export const DEFAULT_AGENT = 'antigravity';
/** How long a prompt waits for the chat of its project to take it. */
export const TAKE_MS = 30_000;
/** How long a cancel waits for the chat to say the agent has stopped. */
export const CANCEL_MS = 5000;
/** How long after a cancel the chat never confirmed, the project may still be running (the next prompt there waits). */
export const MAYBE_RUNNING_MS = 30_000;
/** The longest `wait` of a result. */
export const WAIT_MAX_S = 600;
const BODY_MAX = 64 * 1024;
const TEXT_MAX = 20_000;
const KEPT_TURNS = 50;

/** @typedef {'queued' | 'running' | 'done' | 'error' | 'cancelled'} TurnState */
/**
 * @typedef {{ id: string, projectId: string, project: string, agent: string, text: string, state: TurnState,
 *   result?: string, truncated?: boolean, error?: string, reason?: string, steeredBy?: string, partial?: string, cancelling?: boolean, startedAt: number, endedAt?: number }} BridgeTurn
 */

const ENDED = new Set(['done', 'error', 'cancelled']);
const isEnded = (/** @type {BridgeTurn} */ turn) => ENDED.has(turn.state);

/** The door's address file in `dir`, or null (no door open, or a file that is not one). */
export function readBridgeFile(dir) {
  try {
    const found = JSON.parse(readFileSync(join(dir, BRIDGE_FILE), 'utf8'));
    return Number.isInteger(found?.port) && typeof found?.token === 'string' ? found : null;
  } catch { return null; }
}

/** A reply cut to what `result` keeps. */
export function clipResult(text, max = RESULT_MAX) {
  const s = String(text ?? '').trim();
  return s.length > max ? { text: `${s.slice(0, max - 1)}…`, truncated: true } : { text: s, truncated: false };
}

const sameToken = (/** @type {string} */ given, /** @type {string} */ token) => {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
};

/** How a turn ended when it did not finish: `reason` says who stopped it. */
export const REASONS = ['claude', 'user_stopped', 'user_steered', 'chat_closed'];
/** The longest `partial` (what the agent had said when it was stopped) and `steeredBy` kept. */
export const PARTIAL_MAX = 500;
const tail = (text, max = PARTIAL_MAX) => { const s = String(text ?? '').trim(); return s.length > max ? `…${s.slice(s.length - max + 1)}` : s; };

const brief = (/** @type {BridgeTurn} */ t) => ({
  turnId: t.id, project: t.project, state: t.state, ...(t.reason ? { reason: t.reason } : {}),
});

const view = (/** @type {BridgeTurn} */ t) => ({
  turnId: t.id, project: t.project, agent: t.agent, state: t.state, startedAt: t.startedAt,
  ...(t.endedAt ? { endedAt: t.endedAt } : {}),
  ...(t.result != null ? { result: t.result, truncated: t.truncated === true } : {}),
  ...(t.error ? { error: t.error } : {}),
  ...(t.reason ? { reason: t.reason } : {}),
  ...(t.steeredBy ? { steeredBy: t.steeredBy } : {}),
  ...(t.partial ? { partial: t.partial } : {}),
});

/**
 * Opens the door.
 * @param {{
 *   dir: string,
 *   projects: () => Promise<Array<{ id: string, name?: string, path?: string }>>,
 *   open: (projectId: string) => void,
 *   useAgent?: (agent: string) => string | null,
 *   releaseAgent?: (agent: string) => void,
 *   poke: (projectId: string) => boolean | void,
 *   log?: (line: string) => void,
 *   takeMs?: number,
 *   cancelMs?: number,
 *   maybeMs?: number,
 *   addProject?: (path: string) => Promise<{ id: string, name?: string, path?: string } | null>,
 * }} options `open`: brings the project's page up; `poke`: tells its pages there is something to take (false: it has none open).
 */
export async function startClaudeBridge({ dir, projects, open, poke, useAgent = () => null, releaseAgent = () => {}, log = () => {}, takeMs = TAKE_MS, cancelMs = CANCEL_MS, maybeMs = MAYBE_RUNNING_MS, addProject }) {
  const token = randomBytes(24).toString('base64url');
  /** @type {Map<string, BridgeTurn>} */
  const turns = new Map();
  /** @type {Map<string, Set<() => void>>} */
  const waiting = new Map();
  /** commands for a project's chat, until it takes them */
  /** @type {Map<string, Array<{ type: 'prompt' | 'cancel', turnId: string, text?: string, agent?: string }>>} */
  const pending = new Map();
  const timers = new Map();
  /** agents lent per turn's run: given back when the last turn using one ends */
  /** @type {Map<string, number>} */
  const lentCount = new Map();
  /** projects whose cancelled turn the chat never confirmed: `{ turnId, until }` */
  /** @type {Map<string, { turnId: string, until: number }>} */
  const maybeRunning = new Map();
  const lend = (agent) => { const unusable = useAgent(agent); if (!unusable) lentCount.set(agent, (lentCount.get(agent) ?? 0) + 1); return unusable; };
  const giveBack = (agent) => {
    const n = (lentCount.get(agent) ?? 0) - 1;
    if (n > 0) { lentCount.set(agent, n); return; }
    lentCount.delete(agent);
    if (n === 0) releaseAgent(agent);
  };

  const settle = (/** @type {BridgeTurn} */ turn, /** @type {Partial<BridgeTurn>} */ patch) => {
    if (isEnded(turn)) return;
    Object.assign(turn, patch, { endedAt: Date.now() });
    clearTimeout(timers.get(turn.id));
    timers.delete(turn.id);
    giveBack(turn.agent);
    for (const wake of waiting.get(turn.id) ?? []) wake();
    waiting.delete(turn.id);
    /* only the latest few are kept: an old one is not asked for */
    const done = [...turns.values()].filter(isEnded);
    for (const old of done.slice(0, Math.max(0, done.length - KEPT_TURNS))) turns.delete(old.id);
  };
  const queue = (projectId, command) => {
    pending.set(projectId, [...(pending.get(projectId) ?? []), command]);
    return poke(projectId) !== false;
  };
  const active = (projectId) => [...turns.values()].find((t) => t.projectId === projectId && !isEnded(t));

  async function prompt(body) {
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    const named = typeof body?.project === 'string' ? body.project.trim() : '';
    const agent = typeof body?.agent === 'string' && body.agent.trim() ? body.agent.trim() : DEFAULT_AGENT;
    if (!named) return [400, { error: 'project is required' }];
    if (!text) return [400, { error: 'text is required' }];
    if (text.length > TEXT_MAX) return [400, { error: `text is longer than ${TEXT_MAX} characters` }];
    const all = await projects();
    const lower = named.toLowerCase();
    const real = async (p) => { try { return await realpath(p); } catch { return p; } };
    let folder = null;
    let found;
    if (isAbsolute(named)) {
      /* only a folder that already exists: never one made here */
      try {
        if (!(await stat(named)).isDirectory()) return [400, { error: `"${named}" is not a folder` }];
        folder = await real(named);
      } catch { return [400, { error: `"${named}" is not an existing folder (OpenFilm does not create one)` }]; }
      found = all.find((p) => p.id === named || p.path === named);
      for (const p of all) { if (!found && p.path && await real(p.path) === folder) found = p; }
    } else {
      found = all.find((p) => p.id === named || p.path === named)
        ?? all.find((p) => p.name?.toLowerCase() === lower)
        ?? all.find((p) => p.path && p.path.split(/[\\/]/).pop()?.toLowerCase() === lower);
    }
    if (!found && !(addProject && folder)) {
      return [404, { error: `no project "${named}" in OpenFilm (give its name, or the absolute path of an existing folder to open it as a project)`, projects: all.map((p) => p.name ?? p.id) }];
    }
    if (found) {
      const busy = active(found.id);
      if (busy) return [409, { error: `an agent is already working in "${found.name ?? found.id}"`, turnId: busy.id }];
      const maybe = maybeRunning.get(found.id);
      if (maybe && Date.now() < maybe.until) return [409, { error: `an agent may still be working in "${found.name ?? found.id}": the chat has not said the cancelled turn stopped`, turnId: maybe.turnId }];
    }
    /* the agent is made one of the app's (on for this turn), so the conversation goes on with it and says nothing of it being gone */
    const unusable = lend(agent);
    if (unusable) return [400, { error: unusable }];
    if (!found) {
      try { found = await addProject(folder); } catch (error) { giveBack(agent); return [400, { error: `"${named}" could not be opened as a project: ${error?.message ?? error}` }]; }
      if (!found) { giveBack(agent); return [404, { error: `"${named}" could not be opened as a project` }]; }
    }
    /** @type {BridgeTurn} */
    const turn = {
      id: `claude-${randomBytes(6).toString('hex')}`, projectId: found.id, project: found.name ?? found.id, agent, text,
      state: 'queued', startedAt: Date.now(),
    };
    turns.set(turn.id, turn);
    queue(found.id, { type: 'prompt', turnId: turn.id, text, agent });
    open(found.id);
    timers.set(turn.id, setTimeout(() => {
      if (turn.state !== 'queued') return;
      pending.set(found.id, (pending.get(found.id) ?? []).filter((c) => c.turnId !== turn.id));
      settle(turn, { state: 'error', error: 'the project\'s chat did not take the message (is its page open?)' });
    }, takeMs));
    return [202, { turnId: turn.id, project: turn.project, agent }];
  }

  const find = (id) => turns.get(String(id ?? ''));

  async function route(req, url, body) {
    if (req.method === 'POST' && url.pathname === '/prompt') return prompt(body);
    if (req.method === 'POST' && url.pathname === '/cancel') {
      const turn = find(body?.turnId);
      if (!turn) return [404, { error: 'no such turn' }];
      if (isEnded(turn)) return [200, view(turn)];
      const mine = turn.state === 'queued';
      if (mine) pending.set(turn.projectId, (pending.get(turn.projectId) ?? []).filter((c) => c.turnId !== turn.id));
      else if (!queue(turn.projectId, { type: 'cancel', turnId: turn.id })) {
        /* its page is closed: whether the agent stopped cannot be said, and "cancelled" would say it */
        pending.set(turn.projectId, (pending.get(turn.projectId) ?? []).filter((c) => c.turnId !== turn.id));
        settle(turn, { state: 'error', reason: 'chat_closed', error: 'the project\'s chat is closed, so the turn could not be stopped from here' });
        return [200, view(turn)];
      }
      /* not ended here: the chat says when the agent has stopped (report), so this and the chat agree; if it does not, ended anyway */
      turn.cancelling = true;
      let confirmed = true;
      await new Promise((done) => {
        const wake = () => { clearTimeout(timer); done(undefined); };
        const timer = setTimeout(() => { confirmed = false; waiting.get(turn.id)?.delete(wake); done(undefined); }, cancelMs);
        waiting.set(turn.id, (waiting.get(turn.id) ?? new Set()).add(wake));
      });
      if (!confirmed && !isEnded(turn)) maybeRunning.set(turn.projectId, { turnId: turn.id, until: Date.now() + maybeMs });
      settle(turn, { state: 'cancelled', reason: 'claude' });
      return [200, view(turn)];
    }
    if (req.method === 'GET' && url.pathname === '/status') {
      const id = url.searchParams.get('turnId');
      if (!id) return [200, { turns: [...turns.values()].map(brief) }];
      const turn = find(id);
      return turn ? [200, view(turn)] : [404, { error: 'no such turn' }];
    }
    if (req.method === 'GET' && url.pathname === '/result') {
      const turn = find(url.searchParams.get('turnId'));
      if (!turn) return [404, { error: 'no such turn' }];
      const wait = Math.min(WAIT_MAX_S, Math.max(0, Number(url.searchParams.get('wait')) || 0));
      if (!isEnded(turn) && wait) {
        await new Promise((done) => {
          const wake = () => { clearTimeout(timer); done(undefined); };
          const timer = setTimeout(() => { waiting.get(turn.id)?.delete(wake); done(undefined); }, wait * 1000);
          waiting.set(turn.id, (waiting.get(turn.id) ?? new Set()).add(wake));
        });
      }
      return [200, view(turn)];
    }
    return [404, { error: 'not found' }];
  }

  const server = createServer((req, res) => {
    const reply = (code, value) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    const given = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))?.[1] ?? '';
    if (!given || !sameToken(given, token)) { reply(401, { error: 'unauthorized' }); req.resume(); return; }
    const chunks = [];
    let size = 0;
    req.on('data', (d) => { size += d.length; if (size <= BODY_MAX) chunks.push(d); });
    req.on('end', () => {
      if (size > BODY_MAX) { reply(413, { error: 'body too large' }); return; }
      let body = null;
      try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null; } catch { reply(400, { error: 'body is not JSON' }); return; }
      route(req, new URL(req.url ?? '/', 'http://127.0.0.1'), body).then(([code, value]) => reply(code, value), (error) => {
        log(`claude bridge: ${error?.message ?? error}\n`);
        reply(500, { error: String(error?.message ?? error) });
      });
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(undefined)); });
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  const file = join(dir, BRIDGE_FILE);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify({ port, token, pid: process.pid }), { mode: 0o600 });
  chmodSync(file, 0o600);

  return {
    port,
    token,
    /** What a project's chat has to do (prompts, cancels), once. */
    take(projectId) {
      const commands = pending.get(projectId) ?? [];
      pending.delete(projectId);
      return commands.filter((c) => {
        const turn = turns.get(c.turnId);
        if (!turn) return false;
        if (c.type === 'prompt' && turn.state === 'queued') { turn.state = 'running'; clearTimeout(timers.get(turn.id)); timers.delete(turn.id); }
        return true;
      });
    },
    /** How a turn goes, from the chat that runs it: `{ turnId, state: 'running' | 'done' | 'error' | 'cancelled', result?, error? }`. */
    report(projectId, report) {
      const turn = turns.get(String(report?.turnId ?? ''));
      if (turn && turn.projectId === projectId && maybeRunning.get(projectId)?.turnId === turn.id && ['done', 'error', 'cancelled'].includes(report?.state)) maybeRunning.delete(projectId);
      if (!turn || turn.projectId !== projectId || isEnded(turn)) return false;
      if (report.state === 'running') { turn.state = 'running'; return true; }
      if (report.state === 'done') {
        const { text, truncated } = clipResult(report.result);
        settle(turn, { state: 'done', result: text, truncated });
      } else if (report.state === 'cancelled') {
        const reason = turn.cancelling ? 'claude' : report.reason === 'user_steered' ? 'user_steered' : 'user_stopped';
        settle(turn, {
          state: 'cancelled', reason,
          ...(reason === 'user_steered' && report.steeredBy ? { steeredBy: tail(report.steeredBy) } : {}),
          ...(report.partial ? { partial: tail(report.partial) } : {}),
        });
      }
      else settle(turn, { state: 'error', error: String(report.error ?? 'the agent failed').slice(0, 500) });
      return true;
    },
    /** Closes the door: the file goes, and the turns still open end as errors (their chat is going too). */
    close() {
      try {
        if (existsSync(file) && readBridgeFile(dir)?.token === token) rmSync(file, { force: true });
      } catch { /* left behind: the next start overwrites it */ }
      for (const turn of turns.values()) settle(turn, { state: 'error', error: 'OpenFilm closed' });
      server.close();
      server.closeAllConnections?.();
    },
  };
}

/**
 * `useAgent` for a roster (null while the app is starting): the agent of a turn from the door is on for this run, with
 * the person's own choices (which agents are shown, in Settings) left as they are.
 */
export function agentFrom(roster) {
  return (id) => {
    if (!roster) return 'agents not ready yet';
    if (!roster.list().some((a) => a.id === id)) return `unknown agent "${id}"`;
    if (!roster.lend(id)) return `agent "${id}" is disconnected in OpenFilm (connect it in Settings)`;
    return null;
  };
}

/** `releaseAgent` for a roster: the agent lent for a turn goes back to the person's own choice. */
export function releaseFrom(roster) {
  return (id) => { roster?.unlend(id); };
}

/**
 * `startClaudeBridge`, which can be closed before it has finished opening (the app quitting at once): the file is
 * not left behind. `ready` settles when it is open (or has failed).
 */
export function openClaudeBridge(options) {
  let closed = false;
  /** @type {Awaited<ReturnType<typeof startClaudeBridge>> | null} */
  let door = null;
  const ready = startClaudeBridge(options).then((opened) => {
    door = opened;
    if (closed) opened.close();
    return opened;
  });
  return {
    ready,
    take: (projectId) => door?.take(projectId) ?? [],
    report: (projectId, report) => door?.report(projectId, report) ?? false,
    close() { closed = true; door?.close(); },
  };
}
