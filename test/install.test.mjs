import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse as parseToml } from 'smol-toml';
import { parse as parseJsonc } from 'jsonc-parser';

const installer = fileURLToPath(new URL('../install.mjs', import.meta.url));
const server = fileURLToPath(new URL('../server.mjs', import.meta.url));

async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), 'ishum-install-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, 'bin');
  await mkdir(bin);
  const configs = {
    codex: join(home, '.codex', 'config.toml'),
    claude: join(home, '.claude.json'),
    cursor: join(home, '.cursor', 'mcp.json'),
    antigravity: join(home, '.gemini', 'config', 'mcp_config.json'),
  };

  function run(args, extraEnvironment = {}, script = installer) {
    return spawnSync(process.execPath, [script, ...args], {
      cwd: home,
      encoding: 'utf8',
      env: { HOME: home, PATH: bin, ...extraEnvironment },
      timeout: 5000,
    });
  }

  return { home, bin, configs, run };
}

async function writeConfig(path, content) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

test('creates the four user configs and reports repeated registration', async t => {
  const { configs, run } = await setup(t);
  const args = ['--client', 'all'];
  const first = run(args);
  assert.equal(first.status, 0, first.stderr);
  for (const [name, path] of Object.entries(configs)) {
    assert.match(first.stdout, new RegExp(name + ': configured'));
    const source = await readFile(path, 'utf8');
    const config = name === 'codex' ? parseToml(source).mcp_servers : JSON.parse(source).mcpServers;
    assert.equal(config.ishum.command, process.execPath);
    assert.deepEqual(config.ishum.args, [server]);
    if (name === 'claude') assert.equal(config.ishum.type, 'stdio');
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  }

  const before = await Promise.all(Object.values(configs).map(path => stat(path)));
  const second = run(args);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout.match(/already configured/g).length, 4);
  const after = await Promise.all(Object.values(configs).map(path => stat(path)));
  assert.deepEqual(after.map(file => file.ino), before.map(file => file.ino));
});

test('dry run only reports selected configs and does not create directories', async t => {
  const { home, run } = await setup(t);
  const result = run(['--client', 'codex,antigravity,codex', '--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^codex: would configure/m);
  assert.match(result.stdout, /^antigravity: would configure/m);
  assert.doesNotMatch(result.stdout, /claude|cursor/);
  assert.deepEqual(await readdir(home), ['bin']);
});

test('auto selects a client executable and existing client state', async t => {
  const { bin, configs, run } = await setup(t);
  // The fake CLI would fail if invoked. The installer only probes its presence.
  const cli = join(bin, 'agy');
  await writeFile(cli, '#!/bin/sh\nexit 99\n');
  await chmod(cli, 0o700);
  await writeConfig(configs.cursor, '{}\n');
  const result = run(['--client', 'auto', '--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^cursor: would configure/m);
  assert.match(result.stdout, /^antigravity: would configure/m);
  assert.doesNotMatch(result.stdout, /^claude:/m);
});

test('preserves existing clients, comments, configuration values and file modes', async t => {
  const { configs, run } = await setup(t);
  const toml = [
    '# Existing config',
    'model = "example"',
    'text = """',
    '[mcp_servers.ishum]',
    '"""',
    '[mcp_servers."existing"]',
    'command = "other"',
    'args = ["first", "second"]',
    '',
  ].join('\r\n');
  const claude = '\uFEFF{\r\n  "projects": {"/example": {"trusted":true}},\r\n  "mcpServers": {"existing":{"type":"http","url":"https://example.test/mcp"}}\r\n}\r\n';
  const cursor = '{\n  // kept comment\n  "mcpServers": {"existing": {"command":"other"},},\n}\n';
  const antigravity = '{"schemaVersion":1,"mcpServers":{"existing":{"serverUrl":"https://example.test/mcp"}}}';
  await writeConfig(configs.codex, toml);
  await writeConfig(configs.claude, claude);
  await writeConfig(configs.cursor, cursor);
  await writeConfig(configs.antigravity, antigravity);
  await chmod(configs.codex, 0o640);

  const result = run(['--client', 'all']);
  assert.equal(result.status, 0, result.stderr);

  const codexResult = await readFile(configs.codex, 'utf8');
  assert.ok(codexResult.startsWith(toml));
  assert.doesNotMatch(codexResult, /(?<!\r)\n/);
  assert.equal(parseToml(codexResult).mcp_servers.existing.command, 'other');
  assert.equal((await stat(configs.codex)).mode & 0o777, 0o640);
  const claudeResult = await readFile(configs.claude, 'utf8');
  assert.ok(claudeResult.startsWith('\uFEFF'));
  assert.doesNotMatch(claudeResult, /(?<!\r)\n/);
  const claudeConfig = JSON.parse(claudeResult.slice(1));
  assert.deepEqual(claudeConfig.projects, { '/example': { trusted: true } });
  assert.equal(claudeConfig.mcpServers.existing.url, 'https://example.test/mcp');
  const cursorResult = await readFile(configs.cursor, 'utf8');
  assert.match(cursorResult, /kept comment/);
  assert.equal(parseJsonc(cursorResult).mcpServers.existing.command, 'other');
  assert.equal(parseJsonc(cursorResult).mcpServers.ishum.command, process.execPath);
  const agConfig = JSON.parse(await readFile(configs.antigravity, 'utf8'));
  assert.equal(agConfig.schemaVersion, 1);
  assert.equal(agConfig.mcpServers.existing.serverUrl, 'https://example.test/mcp');
});

test('uses custom config directories and retains absolute checkout paths containing spaces', async t => {
  const { home, configs, run } = await setup(t);
  const otherCodex = join(home, 'custom codex');
  const otherClaude = join(home, 'custom claude');
  const checkout = join(home, 'persistent checkout');
  await mkdir(checkout);
  for (const path of [installer, server]) {
    await copyFile(path, join(checkout, relative(dirname(installer), path)));
  }
  await symlink(join(dirname(installer), 'node_modules'), join(checkout, 'node_modules'));
  const result = run(['--client', 'codex,claude,cursor'], {
    CODEX_HOME: otherCodex,
    CLAUDE_CONFIG_DIR: otherClaude,
  }, join(checkout, 'install.mjs'));
  assert.equal(result.status, 0, result.stderr);
  const codex = parseToml(await readFile(join(otherCodex, 'config.toml'), 'utf8'));
  const claude = JSON.parse(await readFile(join(otherClaude, '.claude.json'), 'utf8'));
  const cursor = JSON.parse(await readFile(configs.cursor, 'utf8'));
  const expected = [await realpath(join(checkout, 'server.mjs'))];
  assert.deepEqual(codex.mcp_servers.ishum.args, expected);
  assert.deepEqual(claude.mcpServers.ishum.args, expected);
  assert.deepEqual(cursor.mcpServers.ishum.args, expected);
  await assert.rejects(stat(configs.codex), { code: 'ENOENT' });
  await assert.rejects(stat(configs.claude), { code: 'ENOENT' });
});

test('a same-name conflict blocks updates to all selected clients', async t => {
  const { configs, run } = await setup(t);
  const original = '{"mcpServers":{"ishum":{"url":"https://example.test/private"}}}\n';
  await writeConfig(configs.antigravity, original);
  const result = run(['--client', 'all']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /antigravity.*different configuration/);
  assert.doesNotMatch(result.stderr, /example.test/);
  assert.equal(await readFile(configs.antigravity, 'utf8'), original);
  await assert.rejects(stat(configs.codex), { code: 'ENOENT' });
  await assert.rejects(stat(configs.claude), { code: 'ENOENT' });
  await assert.rejects(stat(configs.cursor), { code: 'ENOENT' });
});

test('malformed, duplicate, and unextendable settings are preserved', async t => {
  const { configs, run } = await setup(t);
  for (const [name, source, error] of [
    ['claude', '{"mcpServers":{},"mcpServers":{}}', /Duplicate JSON key/],
    ['cursor', '{"mcpServers": broken}', /Expected a valid JSON object/],
    ['codex', '[mcp_servers."ishum".env]\nX = "other"\n', /different configuration/],
    ['codex', 'mcp_servers = { existing = { command = "other" } }\n', /cannot be extended/],
  ]) {
    await writeConfig(configs[name], source);
    const result = run(['--client', name]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
    assert.equal(await readFile(configs[name], 'utf8'), source);
  }
});

test('symbolic link destinations are refused without modifying their targets', async t => {
  const { home, configs, run } = await setup(t);
  const target = join(home, 'managed.json');
  await writeFile(target, '{}');
  await symlink(target, configs.claude);
  const result = run(['--client', 'claude']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /symbolic link/);
  assert.equal(await readFile(target, 'utf8'), '{}');
});

test('invalid selectors and an installer lock leave config untouched', async t => {
  const { home, configs, run } = await setup(t);
  const invalid = run(['--client', 'codex,unknown']);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Invalid --client value/);
  const lock = join(home, '..claude.json.ishum-install');
  await mkdir(lock);
  const blocked = run(['--client', 'claude']);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /has locked/);
  await assert.rejects(stat(configs.claude), { code: 'ENOENT' });
});
