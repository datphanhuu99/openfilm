#!/usr/bin/env node
/**
 * An MCP server (stdio) that lets Claude Code give work to OpenFilm desktop's chat: the message runs in the project's
 * open conversation, with the agent the person has there (Antigravity by default), and only a short reply comes back.
 * It talks to the app's door (src/claude-bridge.mjs), found in the file the app keeps in its data folder while it runs.
 *
 *   claude mcp add openfilm-film -- node apps/desktop/scripts/claude-mcp.mjs
 *
 * `OPENFILM_BRIDGE_DIR`: the app's data folder, when it is not in the usual place.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { BRIDGE_FILE, readBridgeFile } from '../src/claude-bridge.mjs';

export const NOT_RUNNING = 'OpenFilm desktop is not running: open it first.';

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; } };

/** The folders an OpenFilm app keeps its data in (its flavours: OpenFilm, OpenFilm Dev…). */
function dataDirs(env = process.env, home = homedir()) {
  if (env.OPENFILM_BRIDGE_DIR) return [env.OPENFILM_BRIDGE_DIR];
  const roots = process.platform === 'darwin' ? [join(home, 'Library', 'Application Support')]
    : process.platform === 'win32' ? [env.APPDATA].filter(Boolean)
      : [env.XDG_CONFIG_HOME || join(home, '.config')];
  return roots.flatMap((root) => {
    try { return readdirSync(root).filter((name) => /^openfilm/i.test(name)).map((name) => join(root, name)); } catch { return []; }
  });
}

/** The open door's `{ port, token }`: the newest file whose app still runs; null when there is none. */
export function findBridge(env = process.env, home = homedir()) {
  const found = dataDirs(env, home).filter((dir) => existsSync(join(dir, BRIDGE_FILE)))
    .map((dir) => ({ ...readBridgeFile(dir), at: statSync(join(dir, BRIDGE_FILE)).mtimeMs }))
    .filter((door) => door.port && alive(door.pid ?? 0));
  return found.sort((a, b) => b.at - a.at)[0] ?? null;
}

const text = (value, isError = false) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], ...(isError ? { isError: true } : {}) });

export const TOOLS = [
  {
    name: 'film_prompt',
    description: 'Give a message to the agent working in an OpenFilm desktop project (runs in the project\'s open chat; the person sees it). Returns a turnId at once: ask film_result for the reply.',
    inputSchema: { type: 'object', properties: {
      project: { type: 'string', description: 'The project\'s name, id or folder' },
      text: { type: 'string', description: 'The message' },
      agent: { type: 'string', description: 'The agent (default antigravity)' },
    }, required: ['project', 'text'] },
  },
  {
    name: 'film_status',
    description: 'How a turn goes (queued, running, done, error, cancelled); without turnId, all the turns so far.',
    inputSchema: { type: 'object', properties: { turnId: { type: 'string' } } },
  },
  {
    name: 'film_result',
    description: 'The agent\'s last message of a turn (cut to about 2000 characters). `wait`: seconds to wait for the turn to end.',
    inputSchema: { type: 'object', properties: { turnId: { type: 'string' }, wait: { type: 'number', description: 'seconds, at most 600' } }, required: ['turnId'] },
  },
  {
    name: 'film_cancel',
    description: 'Stop a turn.',
    inputSchema: { type: 'object', properties: { turnId: { type: 'string' } }, required: ['turnId'] },
  },
];

/** Runs one tool against the door; every failure is the tool's error, in words. */
export async function callTool(name, args = {}, { find = findBridge, fetchImpl = fetch } = {}) {
  const door = find();
  if (!door) return text(NOT_RUNNING, true);
  const call = async (path, init = {}, wait = 0) => {
    let res;
    try {
      res = await fetchImpl(`http://127.0.0.1:${door.port}${path}`, {
        ...init, headers: { authorization: `Bearer ${door.token}`, 'content-type': 'application/json' },
        signal: AbortSignal.timeout(wait * 1000 + 15_000),
      });
    } catch { throw new Error(NOT_RUNNING); }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body?.error ? `${body.error}${body.projects ? ` (projects: ${body.projects.join(', ')})` : ''}` : `OpenFilm answered ${res.status}`);
    return body;
  };
  try {
    if (name === 'film_prompt') return text(await call('/prompt', { method: 'POST', body: JSON.stringify({ project: args.project, text: args.text, ...(args.agent ? { agent: args.agent } : {}) }) }));
    if (name === 'film_status') return text(await call(`/status${args.turnId ? `?turnId=${encodeURIComponent(args.turnId)}` : ''}`));
    if (name === 'film_result') {
      const wait = Math.min(600, Math.max(0, Number(args.wait) || 0));
      return text(await call(`/result?turnId=${encodeURIComponent(args.turnId ?? '')}${wait ? `&wait=${wait}` : ''}`, {}, wait));
    }
    if (name === 'film_cancel') return text(await call('/cancel', { method: 'POST', body: JSON.stringify({ turnId: args.turnId }) }));
    return text(`unknown tool ${name}`, true);
  } catch (error) {
    return text(error instanceof Error ? error.message : String(error), true);
  }
}

/** One JSON-RPC message of the MCP client → its answer, or null (a notification). */
export async function handleMessage(message, options) {
  const { id, method, params } = message ?? {};
  if (id === undefined) return null;
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  if (method === 'initialize') {
    return ok({ protocolVersion: params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'openfilm-film', version: '1' } });
  }
  if (method === 'ping') return ok({});
  if (method === 'tools/list') return ok({ tools: TOOLS });
  if (method === 'tools/call') return ok(await callTool(params?.name, params?.arguments ?? {}, options));
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `no method ${method}` } };
}

/** One line of input → the line to answer with, or null: unreadable JSON is -32700, a batch -32600 (not supported). */
export async function handleLine(line, options) {
  let message;
  try { message = JSON.parse(line); } catch { return { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }; }
  if (Array.isArray(message) || message === null || typeof message !== 'object') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request: batches are not supported' } };
  }
  return handleMessage(message, options);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const lines = createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    if (!line.trim()) return;
    void handleLine(line).then((answer) => { if (answer) process.stdout.write(`${JSON.stringify(answer)}\n`); });
  });
}
