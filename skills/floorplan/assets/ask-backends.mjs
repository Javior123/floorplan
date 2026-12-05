// Ask backends besides the Claude Code CLI and Codex: the Cursor CLI (read-only ask mode, the person's
// own sign-in) and Grok through the xAI API (a key on this computer, plus a small read-only tool loop
// because the API cannot see the project). No dependencies: Node 18's fetch. The API key is only ever
// placed on the Authorization header of the request to xAI. It is never returned to the browser.
import fs from 'node:fs';
import path from 'node:path';

/** Auto-detect order when nothing is pinned and the map wasn't built by an available backend. */
export const BACKENDS = ['cursor', 'grok', 'claude', 'codex'];

export const BACKEND_NAMES = {
  cursor: 'Cursor CLI',
  grok: 'Grok',
  claude: 'Claude Code CLI',
  codex: 'Codex',
};

/** Flagship chat model on https://api.x.ai/v1 as of late 2026. Override with --model or FLOORPLAN_MODEL. */
export const GROK_DEFAULT_MODEL = 'grok-4.7';
export const XAI_ORIGIN = 'https://api.x.ai/v1';

/** Plain-text setup lines. The page shows these when nothing can answer. They never include a key. */
export const ASK_HINTS = [
  'Cursor CLI: install the agent or cursor-agent command and sign in (agent login). No API key. The map runs it in read-only ask mode.',
  'Grok: set XAI_API_KEY for the map server. The key stays on this computer and is never sent to the browser. The default model is grok-4.7 (override with FLOORPLAN_MODEL or --model).',
  'Claude Code: install the claude command and sign in.',
  'Codex: install the codex command and sign in.',
];

export const LIMITS = {
  maxReadBytes: 48 * 1024,
  maxList: 200,
  maxGrepMatches: 30,
  maxGrepFiles: 1500,
  maxGrepFileBytes: 256 * 1024,
  maxLine: 400,
  maxToolResult: 12_000,
  maxRounds: 6,
  maxPath: 500,
  maxPattern: 80,
};

const SKIP_DIR = new Set(['node_modules', '.git']);

/**
 * Which backend answers. `override` (FLOORPLAN_ASK_BACKEND / --ask-backend, or the older --engine) locks
 * to that one and never falls back. Otherwise the agent that built the map wins when it is available,
 * so a map Claude built still uses Claude Code when `claude` is installed. Then the rest, in BACKENDS order.
 */
export function chooseBackend({ override, builtBy, available } = {}) {
  const known = (k) => BACKENDS.includes(k);
  const on = (k) => !!available?.[k];
  const picked = String(override || '').toLowerCase();
  if (picked) {
    if (!known(picked)) return { engine: null, want: picked, locked: true, unknown: true };
    return { engine: on(picked) ? picked : null, want: picked, locked: true, unknown: false };
  }
  const prefer = known(builtBy) ? builtBy : null;
  const order = prefer ? [prefer, ...BACKENDS.filter((k) => k !== prefer)] : [...BACKENDS];
  const engine = order.find(on) || null;
  return { engine, want: prefer || 'claude', locked: false, unknown: false };
}

/** What to tell a person when asking can't start. `want` is the backend that was asked for, if any. */
export function missingAskMessage(want, { locked = false, unknown = false } = {}) {
  const hints = ASK_HINTS.join(' ');
  if (unknown) return `"${want}" is not an Ask backend (use cursor, grok, claude or codex). ${hints}`;
  const name = BACKEND_NAMES[want];
  const lead = name ? `${name} not found.` : 'No Ask backend is available.';
  const how = locked && name
    ? 'This server was started with FLOORPLAN_ASK_BACKEND (or --ask-backend / --engine) set to that one, so nothing else is tried.'
    : 'Set FLOORPLAN_ASK_BACKEND=cursor|grok|claude|codex to choose one, or install any of these.';
  return `${lead} ${how} ${hints}`;
}

/** Args for `agent` / `cursor-agent` in print mode. Ask mode is read-only; --force and --yolo are never set. */
export function cursorAskArgs({ cliArgs = [], model = '', workspace, session = '' } = {}) {
  const args = [...cliArgs, '-p', '--mode', 'ask', '--output-format', 'stream-json', '--trust', '--workspace', workspace];
  if (model) args.push('--model', model);
  if (session) args.push('--resume', String(session));
  return args;
}

function cursorToolPath(tool) {
  if (!tool || typeof tool !== 'object') return '';
  const call = tool.readToolCall || tool.grepToolCall || tool.globToolCall || tool.lsToolCall || tool.shellToolCall || tool;
  const args = call.args || call.arguments || call;
  return String(args.path || args.file_path || args.target_file || args.pattern || args.command || args.glob_pattern || '');
}

/** One stream-json event from the Cursor CLI, turned into progress text or a final result. */
export function cursorEventEffect(ev) {
  if (!ev || typeof ev !== 'object') return {};
  const session = typeof ev.session_id === 'string' ? ev.session_id : undefined;
  if (ev.type === 'tool_call' && ev.subtype !== 'completed') {
    const detail = cursorToolPath(ev.tool_call);
    const kind = ev.tool_call?.grepToolCall ? 'Searching code' : ev.tool_call?.globToolCall || ev.tool_call?.lsToolCall ? 'Listing files' : 'Reading';
    return { session, progress: detail && kind !== 'Searching code' ? `${kind} ${detail}` : detail && kind === 'Searching code' ? `Searching code for "${detail}"` : kind };
  }
  if (ev.type === 'assistant') {
    const parts = ev.message?.content || [];
    const text = parts.map((p) => (p?.type === 'text' ? p.text : '')).join('');
    return { session, text };
  }
  if (ev.type === 'result') {
    if (ev.is_error || ev.subtype === 'error') return { session, fail: String(ev.result || ev.error || 'Cursor reported an error') };
    return { session, result: String(ev.result ?? '') };
  }
  return { session };
}

function inside(rootReal, target) {
  const rel = path.relative(rootReal, target);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

/**
 * Resolve `userPath` against the project root. Absolute paths, `..`, and symlinks that leave the root
 * are rejected. The returned path is absolute and stays inside the root.
 */
export function safeProjectPath(root, userPath) {
  if (typeof userPath !== 'string' || !userPath.trim()) return { ok: false, error: 'path is required' };
  if (userPath.includes('\0')) return { ok: false, error: 'path is not allowed' };
  if (userPath.length > LIMITS.maxPath) return { ok: false, error: 'path is too long' };
  let rootReal;
  try { rootReal = fs.realpathSync(root); } catch { return { ok: false, error: 'project root is not available' }; }
  const candidate = path.resolve(rootReal, userPath);
  if (!inside(rootReal, candidate)) return { ok: false, error: 'path is outside the project' };
  try {
    const real = fs.realpathSync(candidate);
    if (!inside(rootReal, real)) return { ok: false, error: 'path is outside the project' };
    return { ok: true, abs: real, exists: true };
  } catch (e) {
    if (e.code !== 'ENOENT') return { ok: false, error: 'path is not available' };
    let parent = path.dirname(candidate);
    const missing = [path.basename(candidate)];
    while (!fs.existsSync(parent)) {
      if (parent === path.dirname(parent)) return { ok: false, error: 'path is outside the project' };
      missing.push(path.basename(parent));
      parent = path.dirname(parent);
    }
    let parentReal;
    try { parentReal = fs.realpathSync(parent); } catch { return { ok: false, error: 'path is outside the project' }; }
    if (!inside(rootReal, parentReal)) return { ok: false, error: 'path is outside the project' };
    const abs = path.join(parentReal, ...missing.reverse());
    if (!inside(rootReal, abs)) return { ok: false, error: 'path is outside the project' };
    return { ok: true, abs, exists: false };
  }
}

function cap(text) {
  const s = String(text);
  return s.length > LIMITS.maxToolResult ? s.slice(0, LIMITS.maxToolResult) + '\n…(truncated)' : s;
}

/** Run one read-only tool. The result is text for the model. A bad path is an error string, not file contents. */
export function runProjectTool(root, name, args = {}) {
  try {
    if (name === 'read_file') return cap(readFileTool(root, args.path));
    if (name === 'list_dir') return cap(listDirTool(root, args.path));
    if (name === 'grep') return cap(grepTool(root, args.pattern, args.path));
    return JSON.stringify({ error: 'unknown tool' });
  } catch (e) {
    return JSON.stringify({ error: 'tool failed' });
  }
}

function readFileTool(root, userPath) {
  const safe = safeProjectPath(root, String(userPath ?? ''));
  if (!safe.ok) return JSON.stringify({ error: safe.error });
  if (!safe.exists) return JSON.stringify({ error: 'file not found' });
  const st = fs.statSync(safe.abs);
  if (!st.isFile()) return JSON.stringify({ error: 'not a file' });
  const fh = fs.openSync(safe.abs, 'r');
  try {
    const buf = Buffer.alloc(LIMITS.maxReadBytes + 1);
    const n = fs.readSync(fh, buf, 0, buf.length, 0);
    if (buf.subarray(0, Math.min(n, 8000)).includes(0)) return JSON.stringify({ error: 'not a text file' });
    const text = buf.subarray(0, Math.min(n, LIMITS.maxReadBytes)).toString('utf8');
    return n > LIMITS.maxReadBytes ? text + '\n…(truncated)' : text;
  } finally { fs.closeSync(fh); }
}

function listDirTool(root, userPath) {
  const relPath = userPath == null || userPath === '' ? '.' : String(userPath);
  const safe = safeProjectPath(root, relPath);
  if (!safe.ok) return JSON.stringify({ error: safe.error });
  if (!safe.exists) return JSON.stringify({ error: 'directory not found' });
  const st = fs.statSync(safe.abs);
  if (!st.isDirectory()) return JSON.stringify({ error: 'not a directory' });
  const names = fs.readdirSync(safe.abs, { withFileTypes: true });
  const shown = names.slice(0, LIMITS.maxList).map((e) => e.name + (e.isDirectory() ? '/' : ''));
  return JSON.stringify({ entries: shown, truncated: names.length > LIMITS.maxList });
}

function grepTool(root, pattern, userPath) {
  const pat = String(pattern ?? '');
  if (!pat) return JSON.stringify({ error: 'pattern is required' });
  if (pat.length > LIMITS.maxPattern) return JSON.stringify({ error: 'pattern is too long' });
  let re;
  try { re = new RegExp(pat); } catch { return JSON.stringify({ error: 'pattern is not a valid regular expression' }); }
  const safe = safeProjectPath(root, userPath == null || userPath === '' ? '.' : String(userPath));
  if (!safe.ok) return JSON.stringify({ error: safe.error });
  if (!safe.exists) return JSON.stringify({ error: 'path not found' });
  const rootReal = fs.realpathSync(root);
  const matches = [];
  let files = 0;
  const consider = (abs) => {
    if (matches.length >= LIMITS.maxGrepMatches || files >= LIMITS.maxGrepFiles) return;
    let st;
    try { st = fs.statSync(abs); } catch { return; }
    if (!st.isFile() || st.size > LIMITS.maxGrepFileBytes) return;
    files++;
    const fh = fs.openSync(abs, 'r');
    try {
      const buf = Buffer.alloc(Math.min(st.size, LIMITS.maxGrepFileBytes));
      const n = fs.readSync(fh, buf, 0, buf.length, 0);
      if (buf.subarray(0, Math.min(n, 8000)).includes(0)) return;
      const rel = path.relative(rootReal, abs);
      for (const line of buf.subarray(0, n).toString('utf8').split(/\n/)) {
        if (matches.length >= LIMITS.maxGrepMatches) return;
        if (re.test(line)) matches.push(`${rel}: ${line.slice(0, LIMITS.maxLine)}`);
      }
    } finally { fs.closeSync(fh); }
  };
  const walk = (dir) => {
    if (matches.length >= LIMITS.maxGrepMatches || files >= LIMITS.maxGrepFiles) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (SKIP_DIR.has(e.name)) continue;
      const abs = path.join(dir, e.name);
      const child = safeProjectPath(root, path.relative(rootReal, abs) || e.name);
      if (!child.ok || !child.exists) continue;
      if (e.isDirectory()) walk(child.abs);
      else if (e.isFile()) consider(child.abs);
    }
  };
  const st = fs.statSync(safe.abs);
  if (st.isDirectory()) walk(safe.abs);
  else consider(safe.abs);
  return JSON.stringify({ matches, truncated: matches.length >= LIMITS.maxGrepMatches });
}

export const GROK_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a text file inside the project. Paths outside the project are rejected.',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: 'List one directory inside the project, names only.',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep',
      description: 'Search text files inside the project for a regular expression.',
      parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' } }, required: ['pattern'] },
    },
  },
];

export function xaiChatUrl(env = process.env) {
  const raw = String(env.FLOORPLAN_XAI_BASE_URL || '').trim().replace(/\/$/, '');
  const base = raw || XAI_ORIGIN;
  let u;
  try { u = new URL(base.includes('://') ? base : `https://${base}`); }
  catch { throw new Error('FLOORPLAN_XAI_BASE_URL is not a URL'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('FLOORPLAN_XAI_BASE_URL must be http or https');
  if (u.username || u.password) throw new Error('FLOORPLAN_XAI_BASE_URL must not include a password');
  const pathPart = u.pathname.replace(/\/$/, '');
  const prefix = pathPart.endsWith('/chat/completions') ? pathPart.slice(0, -'/chat/completions'.length) : pathPart;
  return `${u.origin}${prefix}/chat/completions`;
}

function messageText(message) {
  const c = message?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('');
  return '';
}

function redact(text, apiKey) {
  const s = String(text ?? '');
  return apiKey ? s.split(apiKey).join('[redacted]') : s;
}

/**
 * One question through the xAI chat-completions API, with read_file / list_dir / grep executed here.
 * `fetchImpl` is for tests. The key is sent only as a Bearer token.
 */
export async function grokToolLoop({
  apiKey, model = GROK_DEFAULT_MODEL, url, system, question, root,
  fetchImpl = globalThis.fetch, signal, onProgress = () => {}, maxRounds = LIMITS.maxRounds,
} = {}) {
  const key = String(apiKey || '').trim();
  if (!key) throw new Error('XAI_API_KEY is not set');
  const chatUrl = url || xaiChatUrl();
  const messages = [
    { role: 'system', content: String(system || '') },
    { role: 'user', content: String(question || '') },
  ];
  let last = '';
  for (let round = 0; round < maxRounds; round++) {
    const forceFinal = round === maxRounds - 1;
    const body = { model, messages, temperature: 0 };
    if (!forceFinal) body.tools = GROK_TOOLS;
    const init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      redirect: 'error',
      signal,
    };
    // The only call to xAI. Default url is https://api.x.ai/v1/chat/completions (see xaiChatUrl).
    // Redirects are refused so the Bearer token is not forwarded to another host.
    const r = await (fetchImpl ? fetchImpl(chatUrl, init) : fetch(chatUrl, init));
    const raw = await r.text();
    if (raw.length > 2_000_000) throw new Error('Grok response was too large');
    if (!r.ok) {
      const status = r.status;
      throw new Error(`Grok request failed (${status}): ${redact(raw.slice(0, 400), key)}`);
    }
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error('Grok returned something that was not JSON'); }
    const message = data.choices?.[0]?.message || {};
    const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    last = messageText(message);
    if (!calls.length || forceFinal) return { text: last };
    messages.push({ role: 'assistant', content: message.content ?? null, tool_calls: calls });
    for (const call of calls) {
      const toolName = call.function?.name || call.name;
      let toolArgs = {};
      const argText = call.function?.arguments ?? call.arguments ?? '{}';
      try { toolArgs = typeof argText === 'string' ? JSON.parse(argText || '{}') : argText; }
      catch { toolArgs = {}; }
      const label = toolName === 'grep' ? `Searching code for "${String(toolArgs.pattern || '').slice(0, 80)}"`
        : toolName === 'list_dir' ? `Listing ${toolArgs.path || '.'}`
        : `Reading ${toolArgs.path || 'a file'}`;
      onProgress(label);
      const result = toolName ? runProjectTool(root, toolName, toolArgs || {}) : JSON.stringify({ error: 'unknown tool' });
      messages.push({ role: 'tool', tool_call_id: call.id || toolName, content: result });
    }
  }
  return { text: last };
}
