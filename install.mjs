import { constants } from 'node:fs';
import {
  access, link, mkdir, open, rename, rm, rmdir, stat,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { parseTree } from 'jsonc-parser';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';

const serverId = 'ishum';
const serverPath = fileURLToPath(new URL('./server.mjs', import.meta.url));
const launch = { command: process.execPath, args: [serverPath] };
const usage = 'Usage: node install.mjs [--client auto|all|codex,claude,cursor,antigravity] [--dry-run]';

function clientConfigs() {
  const home = homedir();
  const codex = resolve(process.env.CODEX_HOME || join(home, '.codex'));
  const claude = process.env.CLAUDE_CONFIG_DIR ? resolve(process.env.CLAUDE_CONFIG_DIR) : null;
  const cursor = join(home, '.cursor');
  const gemini = join(home, '.gemini');

  return {
    codex: {
      path: join(codex, 'config.toml'),
      commands: ['codex'],
      apps: ['Codex.app', 'ChatGPT.app'],
      indicators: [codex],
    },
    claude: {
      path: join(claude || home, '.claude.json'),
      commands: ['claude'],
      apps: [],
      indicators: [claude || join(home, '.claude')],
      type: 'stdio',
    },
    cursor: {
      path: join(cursor, 'mcp.json'),
      commands: ['cursor', 'cursor-agent'],
      apps: ['Cursor.app'],
      indicators: [cursor],
      type: 'stdio',
    },
    antigravity: {
      path: join(gemini, 'config', 'mcp_config.json'),
      commands: ['agy', 'antigravity'],
      apps: ['Antigravity.app', 'Antigravity IDE.app'],
      indicators: [join(gemini, 'antigravity'), join(gemini, 'antigravity-cli')],
    },
  };
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

async function isExecutable(path) {
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) return false;
    throw error;
  }
}

async function selectClients(selection, clients) {
  const names = Object.keys(clients);
  if (selection === 'all') return names;
  if (selection !== 'auto') {
    const requested = selection.split(',').map(name => name.trim());
    if (requested.some(name => !Object.hasOwn(clients, name))) {
      throw new Error('Invalid --client value. ' + usage);
    }
    return [...new Set(requested)];
  }

  const searchPath = (process.env.PATH || '').split(delimiter).filter(Boolean);
  const detected = await Promise.all(names.map(async name => {
    const { path, commands, apps, indicators } = clients[name];
    const statePaths = [path, ...indicators];
    if (process.platform === 'darwin') {
      for (const app of apps) {
        statePaths.push(join(homedir(), 'Applications', app), join('/Applications', app));
      }
    }
    if ((await Promise.all(statePaths.map(exists))).some(Boolean)) return name;
    const executables = commands.flatMap(command => searchPath.map(dir => join(dir, command)));
    if ((await Promise.all(executables.map(isExecutable))).some(Boolean)) return name;
    return null;
  }));
  return detected.filter(Boolean);
}

function existingMatch(entry) {
  if (!isRecord(entry)) return false;
  const fields = { ...entry };
  return isDeepStrictEqual(fields, launch) || isDeepStrictEqual(fields, { type: 'stdio', ...launch });
}

function isRecord(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

function jsonProperty(object, name) {
  const matches = object.children?.filter(property => property.children[0].value === name) || [];
  if (matches.length > 1) throw new Error(`Duplicate JSON key "${name}".`);
  return matches[0]?.children[1];
}

function insertJsonProperty(source, object, key, value, depth) {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const first = object.children?.[0];
  const last = object.children?.at(-1);
  const firstLineStart = first && source.lastIndexOf('\n', first.offset - 1) + 1;
  const existingIndent = first && source.slice(firstLineStart, first.offset);
  const indent = existingIndent && /^[\t ]+$/.test(existingIndent) ? existingIndent : '  '.repeat(depth);
  const body = JSON.stringify(value, null, indent.endsWith('\t') ? '\t' : 2).replaceAll('\n', eol + indent);
  const property = `${JSON.stringify(key)}: ${body}`;
  if (last) {
    const offset = last.offset + last.length;
    return source.slice(0, offset) + ',' + eol + indent + property + source.slice(offset);
  }
  const offset = object.offset + 1;
  const suffix = source.slice(offset, object.offset + object.length - 1);
  const closingIndent = indent.endsWith('\t') ? indent.slice(0, -1) : '  '.repeat(depth - 1);
  const closingSpace = suffix.includes('\n') ? '' : eol + closingIndent;
  return source.slice(0, offset) + eol + indent + property + closingSpace + source.slice(offset);
}

function updateJson(source, type, client) {
  const entry = type ? { type, ...launch } : launch;
  if (source === null) return JSON.stringify({ mcpServers: { [serverId]: entry } }, null, 2) + '\n';

  const errors = [];
  const cursor = client === 'cursor';
  const root = parseTree(source, errors, { allowTrailingComma: cursor, disallowComments: !cursor });
  if (errors.length || root?.type !== 'object') throw new Error('Expected a valid JSON object.');
  const servers = jsonProperty(root, 'mcpServers');
  if (servers === undefined) return insertJsonProperty(source, root, 'mcpServers', { [serverId]: entry }, 1);
  if (servers.type !== 'object') throw new Error('Expected "mcpServers" to be an object.');

  const existing = jsonProperty(servers, serverId);
  if (existing) {
    // Limit equivalence to the supported launch fields. A customized entry needs review.
    const fields = existing.type === 'object' && existing.children?.map(property => property.children[0].value);
    if (fields && new Set(fields).size === fields.length) {
      const current = Object.fromEntries(fields.map(field => {
        const node = jsonProperty(existing, field);
        const value = node.type === 'array' ? node.children?.map(child => child.value) : node.value;
        return [field, value];
      }));
      if (existingMatch(current)) return source;
    }
    throw new Error(`An existing "${serverId}" server uses a different configuration.`);
  }
  return insertJsonProperty(source, servers, serverId, entry, 2);
}

function updateToml(source) {
  let config;
  try {
    config = parseToml(source || '');
  } catch {
    throw new Error('Expected a valid TOML configuration.');
  }
  if (Object.hasOwn(config, 'mcp_servers')) {
    const servers = config.mcp_servers;
    if (!isRecord(servers)) {
      throw new Error('Expected "mcp_servers" to be a TOML table.');
    }
    if (Object.hasOwn(servers, serverId)) {
      if (existingMatch(servers[serverId])) return source;
      throw new Error(`An existing "${serverId}" server uses a different configuration.`);
    }
  }

  const eol = source?.includes('\r\n') ? '\r\n' : '\n';
  const separator = !source || source.endsWith(eol + eol) ? '' : source.endsWith('\n') ? eol : eol + eol;
  const stanza = stringifyToml({ mcp_servers: { [serverId]: launch } });
  // An inline TOML table cannot be reopened. Fail before writing if appending would conflict.
  const result = (source || '') + separator + stanza.replaceAll('\n', eol);
  try {
    parseToml(result);
  } catch {
    throw new Error('The existing TOML layout cannot be extended by appending an MCP table.');
  }
  return result;
}

async function readConfig(path) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error.code === 'ELOOP') throw new Error('Configuration path is a symbolic link.');
    throw error;
  }
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error('Configuration path is not a regular file.');
    const bytes = await file.readFile();
    let source;
    try {
      source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new Error('Expected a UTF-8 configuration file.');
    }
    return { info, bytes, source };
  } finally {
    await file.close();
  }
}

function sameConfig(previous, current) {
  if (!previous || !current) return previous === current;
  return previous.info.dev === current.info.dev && previous.info.ino === current.info.ino
    && previous.info.mode === current.info.mode && previous.bytes.equals(current.bytes);
}

async function planUpdate(client, config) {
  const { path } = config;
  try {
    const current = await readConfig(path);
    const source = current?.source ?? null;
    const next = client === 'codex' ? updateToml(source) : updateJson(source, config.type, client);
    return { client, path, current, next, changes: next !== source };
  } catch (error) {
    throw new Error(`${client} (${path}): ${error.message}`);
  }
}

async function applyUpdate(plan) {
  const { path, current, next } = plan;
  const directory = dirname(path);
  const lock = join(directory, `.${basename(path)}.ishum-install`);
  const temporary = join(lock, 'config');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`Another Ishum install has locked ${path}.`);
    throw error;
  }

  try {
    const file = await open(temporary, 'wx', 0o600);
    try {
      // Preserve the mode and BOM of existing files. New files are private by default.
      const bom = current?.bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? '\uFEFF' : '';
      await file.writeFile(bom + next, 'utf8');
      if (current) await file.chmod(current.info.mode & 0o777);
      await file.sync();
    } finally {
      await file.close();
    }

    if (!sameConfig(current, await readConfig(path))) {
      throw new Error(`Configuration changed during installation: ${path}. Re-run the installer.`);
    }
    if (current) {
      await rename(temporary, path);
    } else {
      // A hard link publishes a complete new file without overwriting a competing creator.
      await link(temporary, path);
    }
  } finally {
    await rm(temporary, { force: true });
    await rmdir(lock);
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      client: { type: 'string', default: 'auto' },
      'dry-run': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (Number(process.versions.node.split('.')[0]) < 22 || !['darwin', 'linux'].includes(process.platform)) {
    throw new Error('This installer requires Node.js 22 or newer on macOS or Linux.');
  }

  const clients = clientConfigs();
  const selected = await selectClients(values.client, clients);
  if (!selected.length) throw new Error('No supported MCP client was detected. Use --client to select one explicitly.');
  await access(serverPath, constants.R_OK);
  if ([launch.command, serverPath].some(path => /[\x00-\x1f\x7f]|\$\{/.test(path))) {
    throw new Error('The Node and server paths must not contain control characters or variable expressions.');
  }
  if (selected.includes('cursor') && [launch.command, serverPath].some(path => /['"`$&;|<>\\]/.test(path))) {
    throw new Error('Use Node and server paths without shell metacharacters when installing for Cursor.');
  }

  // Check every selected config for conflicts before changing any client.
  const plans = await Promise.all(selected.map(client => planUpdate(client, clients[client])));
  for (const plan of plans) {
    if (plan.changes && !values['dry-run']) await applyUpdate(plan);
    const result = !plan.changes ? 'already configured' : values['dry-run'] ? 'would configure' : 'configured';
    console.log(`${plan.client}: ${result} ${plan.path}`);
  }
}

main().catch(error => {
  console.error(`Ishum MCP installer: ${error.message}`);
  process.exitCode = 1;
});
