import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { serve } from '../server.mjs';

const TOKEN = 'A'.repeat(43);
const GRANT_ID = '12345678-9abc-4def-8abc-123456789abc';
const OTHER_GRANT_ID = '12345678-9abc-4def-8abc-123456789ab1';
const REVIEW_REFERENCE = '12345678-9abc-4def-8abc-123456789ab2';
const BRIEF = { brief: { evidence: { reference: 'test-fixture' } }, prompt: 'Review the fixture.' };
const REVIEW = {
  reviewId: GRANT_ID,
  check: { source: 'app_logs', result: 'pass' },
  recommendation: 'expected',
  reasons: ['matching_app_activity'],
  nextAction: 'review_expected_activity'
};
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
      queueMicrotask(async () => {
        await config.beforeReply?.();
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

async function session(t, sharedHome) {
  const home = sharedHome ?? await homeFixture(t);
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

async function writeReviewShare(ctx, overrides = {}) {
  const { token = TOKEN, expiresAt = Date.now() + 60_000, ...metadata } = overrides;
  await writeShare(ctx.share, token, expiresAt);
  const stats = await lstat(ctx.share);
  const path = join(ctx.directory, `.share-${stats.dev}-${stats.ino}.json`);
  await writeFile(path, JSON.stringify({
    project: '12345678-9abc-4def-8abc-123456789ab3',
    incidentId: '12345678-9abc-4def-8abc-123456789ab4', version: 3,
    grantId: GRANT_ID, reviewReference: REVIEW_REFERENCE, publishedAt: Date.now(), expiresAt, ...metadata
  }), { mode: 0o600 });
  return path;
}

function getBrief(ctx) {
  return ctx.call('tools/call', { name: 'get_fix_brief' });
}

function submit(ctx, args = REVIEW) {
  return ctx.call('tools/call', { name: 'submit_ishum_review', arguments: args });
}

function reviewFile(ctx, grantId = GRANT_ID) {
  return join(ctx.directory, `.review-${grantId}.json`);
}

function assertToolFailure(response, secret = TOKEN) {
  assert.equal(response.result.isError, true);
  assert.equal(JSON.stringify(response).includes(secret), false);
}

test('negotiates stdio, exposes the three tools, and marks a completed handshake', async (t) => {
  const ctx = await session(t);
  ctx.notify('notifications/initialized');
  assert.equal((await ctx.call('server/discover')).error.code, -32601);
  assert.equal((await ctx.call('tools/list')).error.code, -32000);
  assert.equal((await ctx.call('initialize', {})).error.code, -32602);
  await assert.rejects(lstat(ctx.marker), { code: 'ENOENT' });
  const response = await ctx.call('initialize', { ...INITIALIZE, protocolVersion: '2024-11-05' });
  assert.deepEqual(response.result, {
    protocolVersion: '2024-11-05',
    serverInfo: { name: 'ishum-mcp', version: '1.1.0' },
    capabilities: { tools: { listChanged: false } }
  });
  await assert.rejects(lstat(ctx.marker), { code: 'ENOENT' });
  ctx.notify('notifications/initialized');
  const { result } = await ctx.call('tools/list');
  assert.deepEqual(result.tools.map((tool) => tool.name), ['get_fix_brief', 'get_ishum_status', 'submit_ishum_review']);
  for (const tool of result.tools.slice(0, 2)) {
    assert.deepEqual(tool.inputSchema, { type: 'object', properties: {}, additionalProperties: false });
    assert.equal(tool.annotations.readOnlyHint, true);
  }
  const review = result.tools[2];
  assert.deepEqual(review.inputSchema.required, ['reviewId', 'check', 'recommendation', 'reasons', 'nextAction']);
  assert.equal(review.inputSchema.additionalProperties, false);
  assert.equal(review.annotations.readOnlyHint, false);
  const marker = JSON.parse(await readFile(ctx.marker, 'utf8'));
  assert.deepEqual(Object.keys(marker), ['connectedAt', 'version']);
  assert.equal(marker.version, '1.1.0');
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
  assert.match(response.result.content[0].text, /report an inconclusive check and recommend unknown/);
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

test('returns only projected evidence and publishes one advisory review with private permissions', async (t) => {
  const ctx = await session(t);
  await ctx.connect();
  const evidenceSummary = {
    signal: { firstAt: 1700000000000, lastAt: 1700000001000, durationMs: 1000 },
    priorSameSource: { matches: 3, compared: 5 },
    sourceCount: 2,
    nearbySuccesses: 1,
    serverResponses: {
      window: { startAt: 1700000000000, endAt: 1700000001000 },
      statuses: [{ status: 404, count: 10 }], getCount: 7, headCount: 3
    },
    nearbyAccess: {
      window: { startAt: 1699999700000, endAt: 1700000301000 },
      categories: [{ category: 'signin', count: 2 }]
    }
  };
  await writeReviewShare(ctx, {
    evidenceSummary: {
      ...evidenceSummary, raw: TOKEN,
      signal: { ...evidenceSummary.signal, raw: TOKEN },
      nearbyAccess: { ...evidenceSummary.nearbyAccess, categories: [{ category: 'signin', count: 2, raw: TOKEN }] }
    }
  });
  assertToolFailure(await submit(ctx));
  assert.equal(ctx.transport.calls.length, 0);
  const brief = await getBrief(ctx);
  assert.match(brief.result.content[0].text, /submit_ishum_review/);
  assert.deepEqual(JSON.parse(brief.result.content[1].text),
    { ...BRIEF, reviewId: GRANT_ID, reviewReference: REVIEW_REFERENCE, evidenceSummary });
  assert.equal(JSON.stringify(brief).includes(TOKEN), false);
  assertToolFailure(await submit(ctx, { ...REVIEW, reviewId: OTHER_GRANT_ID }));
  assert.equal(ctx.transport.calls.length, 1);
  const result = await submit(ctx);
  assert.deepEqual(JSON.parse(result.result.content[0].text), { submitted: true });
  assert.equal(ctx.transport.calls.length, 2);
  const { reviewId, ...expected } = REVIEW;
  const path = reviewFile(ctx);
  const contents = await readFile(path, 'utf8');
  const receipt = JSON.parse(contents);
  const { submittedAt, ...review } = receipt;
  assert.ok(submittedAt <= Date.now() && submittedAt >= Date.now() - 10_000);
  assert.deepEqual(review, { grantId: reviewId, ...expected });
  assert.equal((await lstat(path)).mode & 0o777, 0o600);
  assert.equal((await lstat(path)).nlink, 1);
  assert.equal((await readdir(ctx.directory)).some((name) => name.endsWith('.tmp')), false);
  assertToolFailure(await submit(ctx, { ...REVIEW, recommendation: 'unknown', nextAction: 'gather_evidence' }));
  assert.equal(await readFile(path, 'utf8'), contents);
});

test('rejects free text, unknown codes, unperformed checks and inconsistent actions before network or write', async (t) => {
  const ctx = await session(t);
  await ctx.connect();
  await writeReviewShare(ctx);
  await getBrief(ctx);
  for (const invalid of [
    { ...REVIEW, explanation: TOKEN },
    { ...REVIEW, reviewId: '../other' },
    { ...REVIEW, check: { ...REVIEW.check, path: TOKEN } },
    { ...REVIEW, check: { source: 'unavailable', result: 'pass' } },
    { ...REVIEW, check: { source: 'app_logs', result: 'inconclusive' } },
    { ...REVIEW, reasons: ['note with free text'] },
    { ...REVIEW, reasons: ['known_test', 'known_test'] },
    { ...REVIEW, reasons: [] },
    { ...REVIEW, nextAction: 'review_abuse' }
  ]) {
    const response = await submit(ctx, invalid);
    assert.equal(response.error.code, -32602);
    assert.equal(JSON.stringify(response).includes(TOKEN), false);
  }
  assert.equal(ctx.transport.calls.length, 1);
  await assert.rejects(lstat(reviewFile(ctx)), { code: 'ENOENT' });
  const result = await submit(ctx, {
    ...REVIEW, check: { source: 'unavailable', result: 'inconclusive' }, recommendation: 'unknown',
    reasons: ['insufficient_evidence'], nextAction: 'gather_evidence'
  });
  assert.deepEqual(JSON.parse(result.result.content[0].text), { submitted: true });
});

test('requires observed facts for proxy reasons and keeps proxy-only intent inconclusive', async (t) => {
  const ctx = await session(t);
  await ctx.connect();
  await writeReviewShare(ctx);
  await getBrief(ctx);
  const proxyReview = {
    ...REVIEW, check: { source: 'proxy_logs', result: 'inconclusive' }, recommendation: 'unknown',
    reasons: ['insufficient_evidence'], nextAction: 'gather_evidence'
  };
  assertToolFailure(await submit(ctx, proxyReview));
  assert.equal(ctx.transport.calls.length, 1);
  await writeReviewShare(ctx, {
    evidenceSummary: {
      nearbySuccesses: 0,
      priorSameSource: { matches: 1, compared: 3 },
      serverResponses: {
        window: { startAt: 1700000000000, endAt: 1700000001000 },
        statuses: [{ status: 404, count: 10 }]
      }
    }
  });
  await getBrief(ctx);
  for (const recommendation of ['expected', 'abuse']) {
    const response = await submit(ctx, { ...proxyReview, recommendation, nextAction: 'leave_unlabeled' });
    assert.equal(response.error.code, -32602);
  }
  assertToolFailure(await submit(ctx, { ...proxyReview, reasons: ['nearby_success'] }));
  assert.equal(ctx.transport.calls.length, 2);
  const reasons = ['route_not_found', 'no_nearby_success', 'prior_source_match'];
  const result = await submit(ctx, { ...proxyReview, reasons });
  assert.deepEqual(JSON.parse(result.result.content[0].text), { submitted: true });
  assert.deepEqual(JSON.parse(await readFile(reviewFile(ctx), 'utf8')).reasons, reasons);
});

test('requires a current read per session and prevents concurrent submissions for one grant', async (t) => {
  const first = await session(t);
  const second = await session(t, first.home);
  await first.connect();
  await second.connect();
  await writeReviewShare(first);
  await getBrief(first);
  assertToolFailure(await submit(second));
  assert.equal(second.transport.calls.length, 0);
  await getBrief(second);
  const submissions = await Promise.all([submit(first), submit(second)]);
  assert.equal(submissions.filter((response) => response.result.isError === true).length, 1);
  assert.equal(submissions.filter((response) =>
    response.result.content[0].text === JSON.stringify({ submitted: true })).length, 1);
  assert.equal((await lstat(reviewFile(first))).nlink, 1);
});

test('refuses replaced, expired, cloud-revoked and concurrently withdrawn shares', async (t) => {
  const ctx = await session(t);
  await ctx.connect();
  await writeReviewShare(ctx);
  await getBrief(ctx);
  const staged = join(ctx.directory, 'replacement');
  await writeShare(staged);
  await rename(staged, ctx.share);
  await writeReviewShare(ctx, { grantId: OTHER_GRANT_ID });
  assertToolFailure(await submit(ctx));
  await getBrief(ctx);
  assertToolFailure(await submit(ctx));
  assert.equal(ctx.transport.calls.length, 2);

  const otherReview = { ...REVIEW, reviewId: OTHER_GRANT_ID };
  ctx.transport.setAnswer({ ...replyBody(), statusCode: 401 });
  assertToolFailure(await submit(ctx, otherReview));
  assert.equal(ctx.transport.calls.length, 3);
  ctx.transport.setAnswer({ ...replyBody(), beforeReply: () => rm(ctx.share) });
  assertToolFailure(await submit(ctx, otherReview));
  assert.equal(ctx.transport.calls.length, 4);
  await assert.rejects(lstat(reviewFile(ctx)), { code: 'ENOENT' });
  await assert.rejects(lstat(reviewFile(ctx, OTHER_GRANT_ID)), { code: 'ENOENT' });

  const now = Date.now();
  let time = now;
  t.mock.method(Date, 'now', () => time);
  ctx.transport.setAnswer(replyBody());
  await writeReviewShare(ctx, { expiresAt: now + 1000 });
  await getBrief(ctx);
  time += 1000;
  assertToolFailure(await submit(ctx));
  assert.equal(ctx.transport.calls.length, 5);
});

test('rejects invalid sidecar paths and never overwrites a symbolic-link review destination', async (t) => {
  const ctx = await session(t);
  await ctx.connect();
  const sidecar = await writeReviewShare(ctx);
  const outside = join(ctx.home, 'elsewhere.json');
  await rename(sidecar, outside);
  await symlink(outside, sidecar);
  const response = await getBrief(ctx);
  assert.deepEqual(JSON.parse(response.result.content[1].text), BRIEF);
  assertToolFailure(await submit(ctx));
  await rm(sidecar);
  await writeReviewShare(ctx);
  await getBrief(ctx);
  await symlink(outside, reviewFile(ctx));
  const original = await readFile(outside, 'utf8');
  assertToolFailure(await submit(ctx));
  assert.ok((await lstat(reviewFile(ctx))).isSymbolicLink());
  assert.equal(await readFile(outside, 'utf8'), original);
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
