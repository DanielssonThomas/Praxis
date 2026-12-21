import { test } from 'node:test';
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../../scripts/desktop/codex-mcp.mjs';
import { clientServer } from '../../scripts/desktop/praxis-client.mjs';

const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const names = (text, regex) => [...text.matchAll(regex)].map(match => match[1]);

// Inspect the host independently of the adapter. Local paths are declared as literals or
// suffixes of a module's endpoint constant. Exclude provider URLs and external Jira REST paths.
function hostPaths() {
  const found = new Set();
  for (const file of globSync('packages/*/src/**/*.ts', { cwd: new URL('../../', import.meta.url) })) {
    const source = read(file.replaceAll('\\', '/'));
    const bindings = new Map();
    const routes = /(?:const\s+(\w+)\s*=\s*)?["'`](?:\/api\/|\$\{(\w+)\}\/)([a-z][a-z0-9/-]*)["'`]/g;
    for (const [, name, base, path] of source.matchAll(routes)) {
      if (base && !bindings.has(base)) continue;
      const full = base ? bindings.get(base) + '/' + path : path;
      if (name) bindings.set(name, full);
      if (full !== 'project-knowledge') found.add(full);
    }
  }
  return found;
}

async function listTools(t, server) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'praxis-inventory', version: '1' });
  await server.connect(b);
  await client.connect(a);
  t.after(() => client.close());
  const { tools, nextCursor } = await client.listTools();
  assert.equal(nextCursor, undefined, 'drain tool pages before evaluating coverage');
  return tools;
}

async function registry(t) {
  const native = read('apps/desktop/src-tauri/src/commands/mod.rs').split('collect_commands![')[1].split('])')[0];
  const registered = names(native, /\b\w+::(\w+)\s*,/g);
  const generated = names(read('apps/desktop/src/generated/desktop-ipc.ts'), /__TAURI_INVOKE(?:<[^\n]*?>)?\("([^"]+)"/g);
  assert.deepEqual(registered.sort(), generated.sort(), 'check the desktop IPC registry and regenerate bindings');
  const require = createRequire(import.meta.url);
  const offline = async () => assert.fail('discovery must not make a host request');
  const tools = await listTools(t, createServer(require, offline));
  const paired = await listTools(t, clientServer(require, {}, offline));
  const choices = (name, field) => tools.find(tool => tool.name === name).inputSchema.properties[field].enum;
  return {
    native: registered,
    read: choices('read', 'view'),
    write: choices('operate', 'operation'),
    operator: tools.map(tool => tool.name),
    paired: paired.map(tool => tool.name),
    scoped: globSync('packages/mcp/src/**/*.ts', { cwd: new URL('../../', import.meta.url) })
      .flatMap(path => names(read(path.replaceAll('\\', '/')), /\.registerTool\(\s*["']([^"']+)["']/g)),
  };
}

function unclassified(actual, document) {
  const classified = new Set(names(document, /`((?:native|read|write|operator|paired|scoped):[^`]+)`/g));
  return Object.entries(actual).flatMap(([kind, values]) => values
    .map(value => `${kind}:${value}`).filter(value => !classified.has(value)));
}

test('all registered desktop, operator and scoped operations have an inventory classification', async t => {
  const actual = await registry(t);
  for (const [kind, entries] of Object.entries(actual)) assert.ok(entries.length > 0, `empty ${kind} registry`);
  const document = read('docs/mcp/operations.md') + '\n' + read('docs/mcp/coverage.md');
  assert.deepEqual(unclassified(actual, document), [], 'Unclassified registered operations');
  const mapped = new Set([...actual.read, ...actual.write, ...names(document, /`host:([a-z0-9/-]+)`/g)]);
  const paths = hostPaths();
  assert.ok(paths.has('workspaces/relocation/recover') && paths.has('activity/operations'));
  assert.deepEqual([...paths].filter(path => !mapped.has(path)), [], 'Unclassified host routes');
});

test('a newly registered operation is reported as unclassified', () => {
  assert.deepEqual(unclassified({ native: ['existing', 'new_command'] }, '`native:existing`'), ['native:new_command']);
});
