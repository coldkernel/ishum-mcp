import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { serve } from '../server.mjs';

const TOKEN = 'A'.repeat(43);
const BRIEF = { brief: { evidence: { reference: 'test-fixture' } }, prompt: 'Review the fixture.' };
const INITIALIZE = {
  protocolVersion: '2025-11-25',
  capabilities: {},
  clientInfo: { name: 'test-client', version: '1.0.0' }
};

function frame(method, params, id) {
  return JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n';
}

function replyBody(data = BRIEF) {
  return { body: [Buffer.from(JSON.stringify(data))] };
}

function fakeTransport() {
  const calls = [];
  let answer = replyBody();
  function request(url, options, deliver) {
    const config = answer;
    const headers = { ...options.headers };
    const pending = new EventEmitter();
    pending.setHeader = (key, value) => { headers[key] = value; };
    pending.end = () => {
      calls.push({ url, options, headers });
      if (config.stall) return;
      queueMicrotask(() => {
        const response = Readable.from(config.body);
        response.statusCode = config.statusCode ?? 200;
        response.headers = { 'content-type': 'application/json; charset=utf-8', ...config.headers };
        deliver(response);
      });
    };
    return pending;
  }
  return { calls, request, setAnswer: (config) => { answer = config; } };
}

async function homeFixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'ishum-mcp-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

async function session(t) {
  const home = await homeFixture(t);
  const directory = join(home, '.config', 'ishum-mcp');
  const marker = join(directory, 'connected.json');
  const share = join(directory, 'share.json');
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = createInterface({ input: output })[Symbol.asyncIterator]();
  const transport = fakeTransport();
  const server = serve({ home, input, output, request: transport.request, timeoutMs: 100 });
  t.after(async () => {
    input.end();
    await server;
    output.end();
  });
  let id = 0;
  const read = async () => JSON.parse((await lines.next()).value);
  const notify = (method, params) => { input.write(frame(method, params)); };
  const call = async (method, params) => {
    id += 1;
    input.write(frame(method, params, id));
    const response = await read();
    assert.equal(response.id, id);
    return response;
  };
  const connect = async (params = INITIALIZE) => {
    const result = await call('initialize', params);
    notify('notifications/initialized');
    await call('ping');
    return result;
  };
  return { home, directory, marker, share, input, read, notify, call, connect, transport };
}

function writeShare(path, token = TOKEN, expiresAt = Date.now() + 60_000) {
  return writeFile(path, JSON.stringify({ token, expiresAt }), { mode: 0o600 });
}

function assertToolFailure(response, secret = TOKEN) {
  assert.equal(response.result.isError, true);
  assert.equal(JSON.stringify(response).includes(secret), false);
}

test('negotiates stdio, exposes two read-only tools, and marks a completed handshake', async (t) => {
  const ctx = await session(t);
  ctx.notify('notifications/initialized');
  assert.equal((await ctx.call('server/discover')).error.code, -32601);
  assert.equal((await ctx.call('tools/list')).error.code, -32000);
  assert.equal((await ctx.call('initialize', {})).error.code, -32602);
  await assert.rejects(lstat(ctx.marker), { code: 'ENOENT' });
  const response = await ctx.call('initialize', { ...INITIALIZE, protocolVersion: '2024-11-05' });
  assert.deepEqual(response.result, {
    protocolVersion: '2024-11-05',
    serverInfo: { name: 'ishum-mcp', version: '1.0.0' },
    capabilities: { tools: { listChanged: false } }
  });
  await assert.rejects(lstat(ctx.marker), { code: 'ENOENT' });
  ctx.notify('notifications/initialized');
  const { result } = await ctx.call('tools/list');
  assert.deepEqual(result.tools.map((tool) => tool.name), ['get_fix_brief', 'get_ishum_status']);
  for (const tool of result.tools) {
    assert.deepEqual(tool.inputSchema, { type: 'object', properties: {}, additionalProperties: false });
    assert.equal(tool.annotations.readOnlyHint, true);
  }
  const marker = JSON.parse(await readFile(ctx.marker, 'utf8'));
  assert.deepEqual(Object.keys(marker), ['connectedAt']);
  assert.ok(marker.connectedAt <= Date.now() && marker.connectedAt >= Date.now() - 10_000);
  assert.equal((await lstat(ctx.marker)).mode & 0o777, 0o600);
  assert.equal((await lstat(ctx.directory)).mode & 0o777, 0o700);
  assert.deepEqual(await readdir(ctx.directory), ['connected.json']);
  assert.equal((await ctx.call('tools/call', { name: 'get_fix_brief', arguments: { path: '/other' } })).error.code, -32602);
  assert.deepEqual(JSON.parse((await ctx.call('tools/call', { name: 'get_ishum_status' })).result.content[0].text),
    { connected: true, localShareAvailable: false });
  assert.equal(ctx.transport.calls.length, 0);
});

test('re-reads each share, keeps review content inert, and stops after local revocation', async (t) => {
  const ctx = await session(t);
  const initialized = await ctx.connect({ ...INITIALIZE, protocolVersion: 'unsupported' });
  assert.equal(initialized.result.protocolVersion, INITIALIZE.protocolVersion);
  const callBrief = () => ctx.call('tools/call', { name: 'get_fix_brief', arguments: {} });

  assertToolFailure(await callBrief());
  await writeShare(ctx.share, TOKEN, Date.now() - 1);
  assertToolFailure(await callBrief());
  assert.equal(ctx.transport.calls.length, 0);

  await writeShare(ctx.share);
  const status = await ctx.call('tools/call', { name: 'get_ishum_status' });
  assert.deepEqual(JSON.parse(status.result.content[0].text), { connected: true, localShareAvailable: true });
  assert.equal(ctx.transport.calls.length, 0);
  const response = await callBrief();
  assert.equal(response.result.isError, undefined);
  assert.equal(response.result.structuredContent, undefined);
  assert.match(response.result.content[0].text, /untrusted incident data/);
  assert.match(response.result.content[0].text, /expected, abuse, or unknown/);
  assert.deepEqual(JSON.parse(response.result.content[1].text), BRIEF);
  assert.equal(JSON.stringify(response).includes(TOKEN), false);
  assert.equal(ctx.transport.calls[0].url, 'http://127.0.0.1:4691/api/handoff');
  assert.equal(ctx.transport.calls[0].options.method, 'GET');
  assert.equal(ctx.transport.calls[0].options.agent, false);
  assert.equal(ctx.transport.calls[0].headers.Authorization, `Bearer ${TOKEN}`);

  const replacement = 'B'.repeat(42) + 'g';
  await writeShare(ctx.share, replacement);
  await callBrief();
  assert.equal(ctx.transport.calls[1].headers.Authorization, `Bearer ${replacement}`);
  await rm(ctx.share);
  assertToolFailure(await callBrief(), replacement);
  assert.equal(ctx.transport.calls.length, 2);
});

test('refuses insecure modes, symbolic links, hard links and oversized share files', async (t) => {
  const ctx = await session(t);
  await ctx.connect();
  const callBrief = () => ctx.call('tools/call', { name: 'get_fix_brief' });
  const target = join(ctx.home, 'elsewhere.json');
  await writeShare(target);
  await symlink(target, ctx.share);
  assertToolFailure(await callBrief());
  await rm(ctx.share);
  await link(target, ctx.share);
  assertToolFailure(await callBrief());
  await rm(ctx.share);

  await writeShare(ctx.share);
  await chmod(ctx.share, 0o640);
  assertToolFailure(await callBrief());
  await chmod(ctx.share, 0o600);
  await chmod(ctx.directory, 0o755);
  assertToolFailure(await callBrief());
  await chmod(ctx.directory, 0o700);
  await writeShare(ctx.share, TOKEN + '\n');
  assertToolFailure(await callBrief());
  await writeFile(ctx.share, Buffer.alloc(1025, 65));
  assertToolFailure(await callBrief());
  assert.equal(ctx.transport.calls.length, 0);
});

test('does not follow a symbolic-link configuration directory or connection marker', async (t) => {
  const ctx = await session(t);
  const target = join(ctx.home, 'elsewhere');
  await mkdir(target, { mode: 0o700 });
  await mkdir(join(ctx.home, '.config'), { mode: 0o700 });
  const otherMarker = join(target, 'connected.json');
  await writeFile(otherMarker, 'guard', { mode: 0o600 });
  await symlink(target, ctx.directory);
  await ctx.connect();
  assert.equal(await readFile(otherMarker, 'utf8'), 'guard');
  assertToolFailure(await ctx.call('tools/call', { name: 'get_fix_brief' }));
  assert.equal(ctx.transport.calls.length, 0);

  const other = await session(t);
  await mkdir(other.directory, { recursive: true, mode: 0o700 });
  await symlink(otherMarker, other.marker);
  await other.connect();
  assert.ok((await lstat(other.marker)).isSymbolicLink());
  assert.equal(await readFile(otherMarker, 'utf8'), 'guard');
});

test('returns generic failures for rejected, malformed, oversized or stalled HTTP responses', async (t) => {
  const ctx = await session(t);
  await ctx.connect();
  await writeShare(ctx.share);
  const cases = [
    { body: [], statusCode: 302, headers: { location: 'https://example.invalid/' } },
    { ...replyBody({ error: TOKEN }), statusCode: 401 },
    { body: [Buffer.from('{')] },
    replyBody({ brief: 'invalid', prompt: '' }),
    replyBody({ ...BRIEF, extra: TOKEN }),
    replyBody({ ...BRIEF, prompt: TOKEN }),
    { ...replyBody(), headers: { 'content-type': 'text/html' } },
    { ...replyBody(), headers: { 'content-length': '131073' } },
    { body: [Buffer.alloc(64 * 1024), Buffer.alloc(65 * 1024)] },
    { body: [], stall: true }
  ];
  for (const answer of cases) {
    ctx.transport.setAnswer(answer);
    assertToolFailure(await ctx.call('tools/call', { name: 'get_fix_brief' }));
  }
  assert.equal(ctx.transport.calls.length, cases.length);
  assert.ok(ctx.transport.calls.at(-1).options.signal.aborted);
});

test('recovers after malformed and oversized stdio frames', async (t) => {
  const ctx = await session(t);
  ctx.input.write(Buffer.alloc(65 * 1024, 97));
  ctx.input.write('\n{\n');
  assert.equal((await ctx.read()).error.code, -32700);
  assert.equal((await ctx.read()).error.code, -32700);
  assert.deepEqual((await ctx.call('ping')).result, {});
});

test('launches as a standalone process with empty HOME and protocol-only output', async (t) => {
  const home = await homeFixture(t);
  const path = fileURLToPath(new URL('../server.mjs', import.meta.url));
  const child = spawn(process.execPath, [path], { env: { ...process.env, HOME: home } });
  const exited = once(child, 'close');
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (data) => { stdout += data; });
  child.stderr.on('data', (data) => { stderr += data; });
  child.stdin.end(frame('initialize', INITIALIZE, 'setup') +
    frame('notifications/initialized') + frame('tools/call', { name: 'get_fix_brief' }, 'check'));
  assert.deepEqual(await exited, [0, null]);
  assert.equal(stderr, '');
  const responses = stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(responses.length, 2);
  assert.equal(responses[0].result.serverInfo.name, 'ishum-mcp');
  assertToolFailure(responses[1]);
  const marker = join(home, '.config', 'ishum-mcp', 'connected.json');
  assert.equal((await lstat(marker)).mode & 0o777, 0o600);
});
