// Cursor CLI and Grok (xAI) as Ask backends: which one is chosen, the read-only Cursor flags,
// and the xAI tool loop refusing paths that leave the project. Network and the real CLIs are mocked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  chooseBackend, missingAskMessage, cursorAskArgs, cursorEventEffect,
  safeProjectPath, runProjectTool, grokToolLoop, xaiChatUrl, GROK_DEFAULT_MODEL, XAI_ORIGIN, ASK_HINTS,
} from '../skills/floorplan/assets/ask-backends.mjs';

const all = { cursor: true, grok: true, claude: true, codex: true };
const none = { cursor: false, grok: false, claude: false, codex: false };

test('an explicit backend is used and never falls back', () => {
  assert.equal(chooseBackend({ override: 'cursor', builtBy: 'claude', available: all }).engine, 'cursor');
  assert.equal(chooseBackend({ override: 'GROK', builtBy: 'claude', available: { ...all, grok: false } }).engine, null);
  const locked = chooseBackend({ override: 'codex', builtBy: 'claude', available: { ...all, codex: false } });
  assert.equal(locked.engine, null);
  assert.equal(locked.want, 'codex');
  assert.equal(locked.locked, true);
  assert.equal(chooseBackend({ override: 'nope', available: all }).unknown, true);
});

test('the agent that built the map wins when it is available, then cursor, grok, claude, codex', () => {
  assert.equal(chooseBackend({ builtBy: 'claude', available: all }).engine, 'claude');
  assert.equal(chooseBackend({ builtBy: 'codex', available: { ...all, codex: false, claude: true } }).engine, 'cursor');
  assert.equal(chooseBackend({ builtBy: 'claude', available: { ...none, codex: true } }).engine, 'codex');
  assert.equal(chooseBackend({ builtBy: 'none', available: { ...none, grok: true, codex: true } }).engine, 'grok');
  assert.equal(chooseBackend({ builtBy: 'cursor', available: { ...none, claude: true } }).engine, 'claude');
  const missing = chooseBackend({ builtBy: 'claude', available: none });
  assert.equal(missing.engine, null);
  assert.equal(missing.want, 'claude');
});

test('when nothing can answer, the message names all four setups and never a key', () => {
  const msg = missingAskMessage('codex', { locked: true });
  assert.match(msg, /Codex not found/);
  for (const phrase of ['Cursor CLI', 'XAI_API_KEY', 'Claude Code', 'codex command', 'FLOORPLAN_ASK_BACKEND']) {
    assert.match(msg, new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  assert.equal(ASK_HINTS.length, 4);
  assert.doesNotMatch(msg, /Bearer |sk-|xai-[A-Za-z0-9]{8}/);
  assert.match(missingAskMessage('nope', { unknown: true }), /not an Ask backend/);
});

test('Cursor print mode is ask (read-only): no --force and no --yolo', () => {
  const args = cursorAskArgs({ cliArgs: ['agent'], model: 'gpt-5', workspace: '/proj', session: 'sess-1' });
  assert.equal(args[0], 'agent');
  assert.ok(args.includes('-p'));
  assert.equal(args[args.indexOf('--mode') + 1], 'ask');
  assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
  assert.ok(args.includes('--trust'));
  assert.equal(args[args.indexOf('--workspace') + 1], '/proj');
  assert.equal(args[args.indexOf('--model') + 1], 'gpt-5');
  assert.equal(args[args.indexOf('--resume') + 1], 'sess-1');
  assert.ok(!args.includes('--force') && !args.includes('--yolo'));
  const bare = cursorAskArgs({ workspace: '/proj' });
  assert.ok(!bare.includes('--model') && !bare.includes('--resume') && !bare.includes('--force'));
});

test('Cursor stream events become progress and a result', () => {
  const read = cursorEventEffect({ type: 'tool_call', subtype: 'started', tool_call: { readToolCall: { args: { path: 'src/app.js' } } } });
  assert.equal(read.progress, 'Reading src/app.js');
  const done = cursorEventEffect({ type: 'result', subtype: 'success', session_id: 's1', result: '{"title":"Hi"}' });
  assert.equal(done.result, '{"title":"Hi"}');
  assert.equal(done.session, 's1');
  assert.match(cursorEventEffect({ type: 'result', subtype: 'error', result: 'not logged in' }).fail, /not logged in/);
});

function tmpProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'floorplan-ask-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'app.js'), 'export const refund = true;\n'.repeat(20));
  return root;
}

test('read, list and grep stay inside the project and long reads are capped', () => {
  const root = tmpProject();
  try {
    const big = 'abcdefghij'.repeat(8000);
    fs.writeFileSync(path.join(root, 'src', 'big.txt'), big);
    const text = runProjectTool(root, 'read_file', { path: 'src/app.js' });
    assert.match(text, /refund/);
    const listed = JSON.parse(runProjectTool(root, 'list_dir', { path: '.' }));
    assert.ok(listed.entries.includes('src/'));
    const found = JSON.parse(runProjectTool(root, 'grep', { pattern: 'refund', path: 'src' }));
    assert.ok(found.matches.some((m) => m.includes('src/app.js')));
    const truncated = runProjectTool(root, 'read_file', { path: 'src/big.txt' });
    assert.ok(truncated.length < big.length);
    assert.match(truncated, /truncated/);
    assert.equal(JSON.parse(runProjectTool(root, 'read_file', { path: 'missing.js' })).error, 'file not found');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('path traversal is rejected and file contents outside the project are not returned', () => {
  const root = tmpProject();
  const outside = path.join(path.dirname(root), 'floorplan-outside-secret.txt');
  fs.writeFileSync(outside, 'SUPERSECRET-OUTSIDE');
  try {
    for (const p of ['../floorplan-outside-secret.txt', path.resolve(root, '../floorplan-outside-secret.txt'), '/etc/passwd', 'src/../../floorplan-outside-secret.txt', 'foo/../../../etc/passwd', 'src/\0/app.js']) {
      const safe = safeProjectPath(root, p);
      assert.equal(safe.ok, false, p);
      const out = runProjectTool(root, 'read_file', { path: p });
      assert.doesNotMatch(out, /SUPERSECRET-OUTSIDE/);
      assert.doesNotMatch(out, /root:x:/);
      assert.match(out, /error/);
    }
    const listed = runProjectTool(root, 'list_dir', { path: '..' });
    assert.doesNotMatch(listed, /SUPERSECRET-OUTSIDE/);
    assert.match(listed, /error/);
    const grepped = runProjectTool(root, 'grep', { pattern: 'SUPERSECRET', path: '..' });
    assert.doesNotMatch(grepped, /SUPERSECRET-OUTSIDE/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { force: true });
  }
});

test('a symlink that points outside the project is rejected', (t) => {
  const root = tmpProject();
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'floorplan-outside-'));
  const secret = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(secret, 'SYMLINK-SECRET');
  try {
    try { fs.symlinkSync(secret, path.join(root, 'leak.txt')); }
    catch (e) {
      if (e.code === 'EPERM' || e.code === 'ENOTSUP') return t.skip('symlinks are not allowed here');
      throw e;
    }
    fs.symlinkSync(outsideDir, path.join(root, 'outdir'));
    for (const p of ['leak.txt', 'outdir/secret.txt']) {
      const out = runProjectTool(root, 'read_file', { path: p });
      assert.doesNotMatch(out, /SYMLINK-SECRET/, p);
      assert.match(out, /outside the project/, p);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('the xAI tool loop sends the key only as a Bearer token, rejects escapes, and parses the answer', async () => {
  const root = tmpProject();
  const outside = path.join(path.dirname(root), 'floorplan-outside-secret.txt');
  fs.writeFileSync(outside, 'SUPERSECRET-OUTSIDE');
  const key = 'floorplan-test-key-9f3a';
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init, body: JSON.parse(init.body) });
    const messages = JSON.parse(init.body).messages;
    const tool = messages.find((m) => m.role === 'tool');
    if (!tool) {
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({
          choices: [{ message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: '../floorplan-outside-secret.txt' }) } }] } }],
        }),
      };
    }
    return {
      ok: true, status: 200,
      text: async () => JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ title: 'Refunds', answer: 'From the map.', items: [] }) } }],
      }),
    };
  };
  try {
    const out = await grokToolLoop({
      apiKey: key, model: GROK_DEFAULT_MODEL, url: 'http://127.0.0.1/v1/chat/completions',
      system: 'answer as JSON', question: 'How do refunds work?', root, fetchImpl,
    });
    assert.match(out.text, /Refunds/);
    assert.equal(seen.length, 2);
    assert.equal(seen[0].init.headers.Authorization, `Bearer ${key}`);
    assert.equal(seen[0].url, 'http://127.0.0.1/v1/chat/completions');
    assert.doesNotMatch(seen[0].init.body, new RegExp(key));
    assert.doesNotMatch(JSON.stringify(seen[1].body), /SUPERSECRET-OUTSIDE/);
    assert.match(JSON.stringify(seen[1].body), /outside the project/);
    assert.equal(xaiChatUrl({}), `${XAI_ORIGIN}/chat/completions`);
    assert.equal(xaiChatUrl({ FLOORPLAN_XAI_BASE_URL: 'http://127.0.0.1:9/v1' }), 'http://127.0.0.1:9/v1/chat/completions');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { force: true });
  }
});

test('an xAI error does not repeat the API key', async () => {
  const key = 'floorplan-test-key-9f3a';
  await assert.rejects(() => grokToolLoop({
    apiKey: key, root: os.tmpdir(), system: 's', question: 'q',
    fetchImpl: async () => ({ ok: false, status: 401, text: async () => `invalid key ${key}` }),
  }), (e) => {
    assert.match(e.message, /401/);
    assert.doesNotMatch(e.message, new RegExp(key));
    return true;
  });
});
