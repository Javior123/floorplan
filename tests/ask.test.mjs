// Asking questions on the map: serve.mjs runs the Claude Code CLI or Codex on the person's own sign-in,
// read-only, and turns their event stream into progress lines and an answer board. Stand-in CLIs
// (fixtures/fake-cli) record what they were given, so these run without either one installed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { REPO, shopApp, run, cleanup } from './helpers.mjs';

const FAKE = path.join(REPO, 'tests', 'fixtures', 'fake-cli');
let root;
const servers = [];

/** Starts the map's server with these environment overrides; returns { base, token, page, log }. */
async function serve(env) {
  const log = path.join(root, `fake-${servers.length}.log`);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const server = spawn(process.execPath, [path.join(root, 'floorplan', 'serve.mjs'), '--port', String(port), '--no-open'], {
    cwd: root, env: { ...process.env, FLOORPLAN_NO_PROMPTS: '1', FLOORPLAN_ENGINE: '', FLOORPLAN_ASK_BACKEND: '', XAI_API_KEY: '', FLOORPLAN_XAI_BASE_URL: '', FLOORPLAN_CURSOR: path.join(root, 'no-such-cursor'), FAKE_LOG: log, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  servers.push(server);
  const base = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`server didn't start: ${out}`)), 20000);
    server.stdout.on('data', (d) => { out += d; const m = /Floorplan: (http:\/\/\S+)/.exec(out); if (m) { clearTimeout(timer); resolve(m[1]); } });
    server.on('exit', (code) => reject(new Error(`server exited (${code}): ${out}`)));
  });
  const html = await (await fetch(base + '/')).text();
  const page = JSON.parse(/window\.FLOORPLAN_SERVER=(\{.*?\});/.exec(html)[1]);
  return { base, token: page.token, page, calls: () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) };
}

/** Asks one question and returns its server-sent events as [{ event, data }]. */
async function ask(s, question, session) {
  const r = await fetch(s.base + '/api/ask', { method: 'POST', headers: { 'content-type': 'application/json', 'x-floorplan-token': s.token }, body: JSON.stringify({ question, session }) });
  return (await r.text()).split('\n\n').filter(Boolean).map((b) => ({ event: /^event: (\w+)/.exec(b)[1], data: JSON.parse(/^data: (.*)$/m.exec(b)[1]) }));
}
const pick = (events, name) => events.filter((e) => e.event === name).map((e) => e.data);

// built "by Claude Code" whichever agent runs the tests, so the engine order below is predictable
before(() => { root = shopApp(); run('scan.mjs', root); run('build.mjs', root, '--no-claude-md', '--agent', 'claude'); });
after(async () => {
  // wait for the servers to exit first: on Windows their working folder can't be removed while they run
  await Promise.all(servers.filter((s) => s.exitCode === null).map((s) => new Promise((resolve) => { s.once('exit', resolve); s.kill(); })));
  cleanup(root);
});

test('with only Codex installed, questions run through Codex, read-only and out of its history', async () => {
  const s = await serve({ FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'), FLOORPLAN_CODEX: path.join(FAKE, 'fake-codex.mjs') });
  assert.equal(s.page.engine, 'codex');
  assert.equal(s.page.cli, true);

  const events = await ask(s, 'How do refunds work?');
  assert.deepEqual(pick(events, 'progress').map((p) => p.text), ['Searching the map for "refund"', 'Reading shop-api/routes/orders.js']);
  const [answer] = pick(events, 'answer');
  assert.equal(answer.title, 'Refunds');
  assert.deepEqual(answer.items.map((i) => i.id), ['f:shop-api/routes/orders.js']);
  assert.match(answer.session, /^[0-9a-f]{16}$/);

  const [call] = s.calls();
  const flag = (name) => call.args[call.args.indexOf(name) + 1];
  assert.equal(call.args[0], 'exec');
  assert.equal(flag('--sandbox'), 'read-only');
  assert.ok(call.args.includes('--ephemeral'), 'nothing is saved to the Codex history');
  // Node runs serve.mjs from its real path, and on macOS the temp folder /var/… is really /private/var/…
  assert.equal(fs.realpathSync(flag('-C')), fs.realpathSync(root));
  assert.match(call.input, /How do refunds work\?/);
  assert.match(call.input, /node floorplan\/query\.mjs/);
});

test('Codex gets an answer schema it accepts: every property required, nothing extra', async () => {
  const s = await serve({ FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'), FLOORPLAN_CODEX: path.join(FAKE, 'fake-codex.mjs') });
  await ask(s, 'What is this?');
  const { schema } = s.calls()[0];
  const check = (node, where) => {
    if (node.type === 'object') {
      assert.equal(node.additionalProperties, false, where);
      assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort(), where);
      for (const [k, v] of Object.entries(node.properties)) check(v, `${where}.${k}`);
    }
    if (node.type === 'array') check(node.items, `${where}[]`);
  };
  check(schema, 'answer');
  assert.ok(schema.required.includes('steps') && schema.required.includes('followups'));
});

test('a Codex follow-up carries the conversation so far', async () => {
  const s = await serve({ FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'), FLOORPLAN_CODEX: path.join(FAKE, 'fake-codex.mjs') });
  const [first] = pick(await ask(s, 'How do refunds work?'), 'answer');
  const [second] = pick(await ask(s, 'Who can ask for one?', first.session), 'answer');
  assert.equal(second.session, first.session);
  const calls = s.calls();
  assert.doesNotMatch(calls[0].input, /Earlier in this conversation/);
  assert.match(calls[1].input, /Earlier in this conversation:\nQ: How do refunds work\?\nA: Refunds go through/);
  // an unknown session starts a fresh conversation
  const [other] = pick(await ask(s, 'Start over', 'not-a-session'), 'answer');
  assert.notEqual(other.session, first.session);
  assert.doesNotMatch(s.calls()[2].input, /Earlier in this conversation/);
});

test('a signed-out Codex says so, so the map can tell the person to sign in', async () => {
  const s = await serve({ FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'), FLOORPLAN_CODEX: path.join(FAKE, 'fake-codex.mjs') });
  const [failure] = pick(await ask(s, 'SIGNED-OUT question'), 'failure');
  assert.equal(failure.code, 'not_logged_in');
  assert.equal(pick(await ask(s, 'SIGNED-OUT again'), 'answer').length, 0);
});

test('the Claude Code CLI comes first for a map Claude built, with read-only tools, and follow-ups resume', async () => {
  const s = await serve({ FLOORPLAN_CLAUDE: path.join(FAKE, 'fake-claude.mjs'), FLOORPLAN_CODEX: path.join(FAKE, 'fake-codex.mjs') });
  assert.equal(s.page.engine, 'claude');
  const events = await ask(s, 'How do refunds work?');
  assert.deepEqual(pick(events, 'progress').map((p) => p.text), ['Reading the map overview', 'Reading shop-api/routes/orders.js']);
  const [answer] = pick(events, 'answer');
  assert.equal(answer.session, 'test-session');
  await ask(s, 'And then?', answer.session);
  const [first, second] = s.calls();
  assert.ok(first.args.includes('-p'));
  assert.deepEqual(first.args.slice(first.args.indexOf('--allowedTools') + 1), ['Bash(node floorplan/query.mjs:*)', 'Read', 'Grep', 'Glob']);
  assert.ok(first.args.slice(first.args.indexOf('--disallowedTools') + 1).includes('Read(floorplan/index.html)'), 'the generated map page is off limits');
  // none of the person's MCP servers: the empty config arrives as one argument, exactly, on every platform
  assert.ok(first.args.includes('--strict-mcp-config'), 'only the MCP servers given here');
  assert.equal(first.args[first.args.indexOf('--mcp-config') + 1], '{"mcpServers":{}}');
  assert.deepEqual(JSON.parse(first.args[first.args.indexOf('--mcp-config') + 1]), { mcpServers: {} });
  assert.ok(second.args.includes('--strict-mcp-config') && second.args.includes('--mcp-config'), 'follow-ups too');
  assert.equal(first.input, 'How do refunds work?');
  assert.equal(second.args[second.args.indexOf('--resume') + 1], 'test-session');
});

test('a person with many MCP servers still gets answers: Claude Code is started with none of them', async () => {
  const s = await serve({ FAKE_MANY_MCP: '1', FLOORPLAN_CLAUDE: path.join(FAKE, 'fake-claude.mjs'), FLOORPLAN_CODEX: path.join(root, 'no-such-cli') });
  const events = await ask(s, 'How do refunds work?');
  assert.deepEqual(pick(events, 'failure'), []);
  assert.equal(pick(events, 'answer')[0]?.title, 'Refunds');
  // the same for the other kinds of request: a new guided flow
  const flow = await fetch(s.base + '/api/ask', { method: 'POST', headers: { 'content-type': 'application/json', 'x-floorplan-token': s.token }, body: JSON.stringify({ question: 'Show checkout', mode: 'flow' }) });
  assert.doesNotMatch(await flow.text(), /Prompt is too long/);
  for (const call of s.calls()) assert.equal(call.args[call.args.indexOf('--mcp-config') + 1], '{"mcpServers":{}}');
});

test('--engine picks one CLI and never falls back to the other', async () => {
  const s = await serve({ FLOORPLAN_ENGINE: 'codex', FLOORPLAN_CLAUDE: path.join(FAKE, 'fake-claude.mjs'), FLOORPLAN_CODEX: path.join(root, 'no-such-cli') });
  assert.equal(s.page.cli, false);
  assert.equal(s.page.want, 'codex');
  const [failure] = pick(await ask(s, 'Anything?'), 'failure');
  assert.equal(failure.code, 'cli_missing');
  assert.match(failure.message, /Codex not found/);
});

// Windows: a newer npm install of Claude Code has the real program at <npm>/node_modules/@anthropic-ai/claude-code/bin/claude.exe, no cli.js, and only
// shell shims beside it (the extensionless "claude" that `where claude` lists first, and claude.cmd), which can't be spawned. The server must use the real program.
test('on Windows, a Claude Code npm install with only bin/claude.exe is found and run (not the shell shim)', { skip: process.platform !== 'win32' }, async () => {
  const npm = path.join(root, 'fake-npm');
  const pkg = path.join(npm, 'node_modules', '@anthropic-ai', 'claude-code', 'bin');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(npm, 'claude'), '#!/bin/sh\n'); // the shim: a text file that can't be run
  const fakeExe = path.join(pkg, 'claude.exe');
  fs.copyFileSync(process.execPath, fakeExe); // a program that answers --version (a copy, not a link: a link can't be removed afterwards on some Windows runners)
  fs.chmodSync(fakeExe, 0o666); // the copy keeps Node's read-only flag, which stops the folder being cleaned up
  const s = await serve({ FLOORPLAN_CLAUDE: path.join(npm, 'claude'), FLOORPLAN_CODEX: path.join(root, 'no-such-cli') });
  assert.equal(s.page.engine, 'claude');
  assert.equal(s.page.version, process.version);
});

test('questions can run through the Cursor CLI in read-only ask mode, and the answer names it', async () => {
  const s = await serve({
    FLOORPLAN_ASK_BACKEND: 'cursor',
    FLOORPLAN_CURSOR: path.join(FAKE, 'fake-cursor.mjs'),
    FLOORPLAN_CLAUDE: path.join(FAKE, 'fake-claude.mjs'),
    FLOORPLAN_CODEX: path.join(FAKE, 'fake-codex.mjs'),
  });
  assert.equal(s.page.engine, 'cursor');
  assert.equal(s.page.label, 'Cursor CLI');
  const events = await ask(s, 'How do refunds work?');
  assert.deepEqual(pick(events, 'progress').map((p) => p.text), ['Reading shop-api/routes/orders.js']);
  const [answer] = pick(events, 'answer');
  assert.equal(answer.title, 'Refunds');
  assert.equal(answer.backend, 'cursor');
  assert.equal(answer.backendLabel, 'Cursor CLI');
  const [call] = s.calls();
  assert.equal(call.args[call.args.indexOf('--mode') + 1], 'ask');
  assert.ok(call.args.includes('-p'));
  assert.equal(call.args[call.args.indexOf('--output-format') + 1], 'stream-json');
  assert.ok(call.args.includes('--trust'));
  assert.ok(!call.args.includes('--force') && !call.args.includes('--yolo'));
  assert.equal(fs.realpathSync(call.args[call.args.indexOf('--workspace') + 1]), fs.realpathSync(root));
  const html = await (await fetch(s.base + '/')).text();
  assert.match(html, /Answered by/);
  assert.match(html, /cursor-agent/);
});

test('FLOORPLAN_ASK_BACKEND pins one backend and does not fall back to another that is installed', async () => {
  const s = await serve({
    FLOORPLAN_ASK_BACKEND: 'cursor',
    FLOORPLAN_CURSOR: path.join(root, 'no-such-cursor'),
    FLOORPLAN_CLAUDE: path.join(FAKE, 'fake-claude.mjs'),
    FLOORPLAN_CODEX: path.join(FAKE, 'fake-codex.mjs'),
  });
  assert.equal(s.page.cli, false);
  assert.equal(s.page.want, 'cursor');
  const [failure] = pick(await ask(s, 'Anything?'), 'failure');
  assert.equal(failure.code, 'cli_missing');
  assert.match(failure.message, /Cursor CLI not found/);
  for (const phrase of ['XAI_API_KEY', 'Claude Code', 'Codex', 'FLOORPLAN_ASK_BACKEND']) assert.match(failure.message, new RegExp(phrase));
});

test('with no backend, asking explains how to set up all four, and the page holds no API key', async () => {
  const key = 'floorplan-test-key-should-not-leak';
  const s = await serve({
    FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'),
    FLOORPLAN_CODEX: path.join(root, 'no-such-cli'),
    FLOORPLAN_CURSOR: path.join(root, 'no-such-cursor'),
    XAI_API_KEY: '',
  });
  assert.equal(s.page.cli, false);
  const html = await (await fetch(s.base + '/')).text();
  assert.match(html, /XAI_API_KEY/);
  assert.match(html, /cursor-agent/);
  assert.match(html, /Claude Code/);
  assert.match(html, /Codex/);
  assert.doesNotMatch(html, new RegExp(key));
  const [failure] = pick(await ask(s, 'Hi'), 'failure');
  assert.equal(failure.code, 'cli_missing');
  for (const phrase of ['Cursor CLI', 'XAI_API_KEY', 'Claude Code', 'Codex']) assert.match(failure.message, new RegExp(phrase));
});

test('Grok answers through the xAI tool loop, rejects a path outside the project, and the key stays off the page', async () => {
  const secret = path.join(path.dirname(root), 'floorplan-grok-secret.txt');
  fs.writeFileSync(secret, 'SUPERSECRET-GROK');
  const key = 'floorplan-test-key-9f3a';
  let toolBody = '';
  const mock = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      if (req.headers.authorization !== `Bearer ${key}`) { res.writeHead(401); return res.end('no'); }
      const tool = (body.messages || []).find((m) => m.role === 'tool');
      if (!tool) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ choices: [{ message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: '../floorplan-grok-secret.txt' }) } }] } }] }));
      }
      toolBody = String(tool.content || '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ title: 'Refunds', answer: 'Refunds go through [[f:shop-api/routes/orders.js]].', items: [{ id: 'f:shop-api/routes/orders.js', note: 'Orders.' }] }) } }] }));
    });
  });
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const xaiPort = mock.address().port;
  try {
    const s = await serve({
      FLOORPLAN_ASK_BACKEND: 'grok',
      XAI_API_KEY: key,
      FLOORPLAN_XAI_BASE_URL: `http://127.0.0.1:${xaiPort}/v1`,
      FLOORPLAN_CLAUDE: path.join(FAKE, 'fake-claude.mjs'),
      FLOORPLAN_CURSOR: path.join(root, 'no-such-cursor'),
      FLOORPLAN_CODEX: path.join(root, 'no-such-cli'),
    });
    assert.equal(s.page.engine, 'grok');
    assert.equal(s.page.model, 'grok-4.7');
    const html = await (await fetch(s.base + '/')).text();
    assert.doesNotMatch(html, new RegExp(key));
    const health = await (await fetch(s.base + '/api/health', { headers: { 'x-floorplan-token': s.token } })).json();
    assert.doesNotMatch(JSON.stringify(health), new RegExp(key));
    assert.equal(health.engine, 'grok');
    const events = await ask(s, 'How do refunds work?');
    const [answer] = pick(events, 'answer');
    assert.equal(answer?.title, 'Refunds');
    assert.equal(answer.backend, 'grok');
    assert.equal(answer.backendLabel, 'Grok');
    assert.match(toolBody, /outside the project/);
    assert.doesNotMatch(toolBody, /SUPERSECRET-GROK/);
    assert.ok(pick(events, 'progress').some((p) => /Reading/.test(p.text)));
  } finally {
    await new Promise((resolve) => mock.close(resolve));
    fs.rmSync(secret, { force: true });
  }
});
