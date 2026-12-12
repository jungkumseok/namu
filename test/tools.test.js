// Calls the tools through a real MCP client, so argument validation and defaults
// run exactly as they do for the model. No model involved.
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildMcpServer as build, emailTool, TASK_NOTES } from '../src/mcp.js';
// As Namu builds it in agent.js.
const buildMcpServer = (session, tree) => build(session, tree, { treeNotes: TASK_NOTES, tools: [emailTool()] });
import { TreeOfKnowledge } from '../src/tok.js';
import { throwawayMongo } from './helpers.js';

const uri = await throwawayMongo();

process.on('warning', (w) => {
  if (w.code === 'CLAUDE_SDK_MCP_TOOL_SCHEMA_UNCONVERTIBLE') console.log(`WARNING ${w.message}`);
});

const tree = await TreeOfKnowledge({ uri, dbName: 'mcptest' });

async function connect(session) {
  const server = buildMcpServer(session, tree);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(a);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(b);
  return client;
}

const alice = await connect({ client: 'telegram', id: '100' });
const bob = await connect({ client: 'repl', id: 'bob' });

const raw = (client, name, args = {}) => client.callTool({ name, arguments: args });
async function call(client, name, args) {
  const res = await raw(client, name, args);
  assert.ok(!res.isError, `${name} failed: ${res.content[0].text}`);
  return JSON.parse(res.content[0].text);
}
async function fails(client, name, args, pattern) {
  const res = await raw(client, name, args);
  assert.ok(res.isError, `${name} should have failed, got ${res.content[0].text.slice(0, 200)}`);
  assert.match(res.content[0].text, pattern);
}

let passed = 0;
let failed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const SRC = 'test source';

test('all tools listed, with usable schemas', async () => {
  const { tools } = await alice.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    'create_entity', 'define_type', 'find_entities', 'get_ancestors', 'get_current_time', 'get_entity', 'get_history',
    'get_related', 'get_session_info', 'get_skill', 'get_starting_context', 'list_removals', 'list_types', 'move_entity', 'relate', 'remove_entity',
    'remove_relation', 'restore_removal', 'restore_version', 'search', 'send_email', 'update_entity', 'update_relation',
  ]);
  for (const t of tools) {
    assert.equal(t.inputSchema.type, 'object', t.name);
    assert.ok(t.description.length > 10, t.name);
  }
  const create = tools.find((t) => t.name === 'create_entity');
  assert.ok(create.inputSchema.required.includes('source'));
  assert.ok(JSON.stringify(create.inputSchema.properties.children).length > 20);
  assert.ok(tools.find((t) => t.name === 'update_entity').inputSchema.required.includes('expectedVersion'));
  assert.ok(tools.find((t) => t.name === 'remove_entity').inputSchema.required.includes('expectedVersion'));
});

test('rules: source and expectedVersion are required', async () => {
  await call(alice, 'define_type', { name: 'note', kind: 'entity', description: 'A note' });
  await fails(alice, 'create_entity', { type: 'note', summary: 's' }, /source/i);
  const e = await call(alice, 'create_entity', { type: 'note', summary: 's', source: SRC });
  await fails(alice, 'update_entity', { key: e.key, summary: 'x', source: SRC }, /expectedVersion/i);
  await fails(alice, 'update_entity', { key: e.key, summary: 'x', expectedVersion: 1 }, /source/i);
  await fails(alice, 'move_entity', { key: e.key, parent: null, source: SRC }, /expectedVersion/i);
  await fails(alice, 'remove_entity', { key: e.key }, /expectedVersion/i);
  await fails(alice, 'restore_version', { kind: 'entity', key: e.key, version: 1 }, /expectedVersion/i);
});

test('no way to remove a type or choose a key', async () => {
  await assert.rejects(async () => {
    const res = await raw(alice, 'remove_type', { name: 'note' });
    if (res.isError) throw new Error(res.content[0].text);
  }, /not found/i);
  const e = await call(alice, 'create_entity', { type: 'note', summary: 's', source: SRC, key: 'chosen' });
  assert.notEqual(e.key, 'chosen');
});

test('nested create: keys returned, source passed down, no content echoed', async () => {
  const e = await call(alice, 'create_entity', {
    type: 'note', summary: 'root', content: { big: 'x'.repeat(1000) }, source: 'from a book',
    children: [
      { type: 'note', summary: 'child', content: { c: 1 }, children: [{ type: 'note', summary: 'grandchild' }] },
    ],
  });
  assert.ok(!('content' in e));
  assert.equal(e.version, 1);
  const gkey = e.children[0].children[0].key;
  const g = await call(alice, 'get_entity', { key: gkey });
  assert.equal(g.source, 'from a book');
  assert.equal(g.summary, 'grandchild');
  const anc = await call(alice, 'get_ancestors', { key: gkey });
  assert.deepEqual(anc.map((a) => a.summary), ['child', 'root']);
  assert.ok(!('content' in anc[0]));
  const d2 = await call(alice, 'get_entity', { key: e.key, depth: 2 });
  assert.equal(d2.content.big.length, 1000);
  assert.equal(d2.children[0].children[0].summary, 'grandchild');
  assert.ok(!('content' in d2.children[0]));
  const d1 = await call(alice, 'get_entity', { key: e.key, depth: 1, withChildContent: true });
  assert.deepEqual(d1.children[0].content, { c: 1 });
  await fails(alice, 'get_entity', { key: e.key, depth: 9 }, /depth|less than|<=/i);
});

test('get_entity caps children per level, find_entities pages through all', async () => {
  const root = await call(alice, 'create_entity', {
    type: 'note', summary: 'wide', source: SRC,
    children: Array.from({ length: 30 }, (_, i) => ({ type: 'note', summary: `c${i}` })),
  });
  const got = await call(alice, 'get_entity', { key: root.key, depth: 1 });
  assert.equal(got.children.length, 25);
  const p1 = await call(alice, 'find_entities', { parent: root.key, limit: 20 });
  assert.equal(p1.results.length, 20);
  assert.equal(p1.nextSkip, 20);
  assert.ok(!('content' in p1.results[0]));
  const p2 = await call(alice, 'find_entities', { parent: root.key, limit: 20, skip: 20 });
  assert.equal(p2.results.length, 10);
  assert.equal(p2.nextSkip, null);
  const dflt = await call(alice, 'find_entities', { parent: root.key });
  assert.equal(dflt.results.length, 20, 'default limit applies');
  await fails(alice, 'find_entities', { limit: 1000 }, /limit|less than|<=/i);
  const roots = await call(alice, 'find_entities', { parent: null, limit: 100 });
  assert.ok(roots.results.some((r) => r.key === root.key));
  assert.ok(!roots.results.some((r) => r.parent));
});

test('find_entities where: exact matches, operators not interpreted', async () => {
  await call(alice, 'define_type', { name: 'place', kind: 'entity', description: 'A place' });
  await call(alice, 'create_entity', { type: 'place', summary: 'A', content: { address: { city: 'Lima' } }, source: SRC });
  await call(alice, 'create_entity', { type: 'place', summary: 'B', content: { address: { city: 'Oslo' } }, source: SRC });
  const hit = await call(alice, 'find_entities', { where: { 'address.city': 'Lima' }, withContent: true });
  assert.equal(hit.results.length, 1);
  assert.equal(hit.results[0].content.address.city, 'Lima');
  const op = await call(alice, 'find_entities', { type: 'place', where: { 'address.city': { $ne: 'x' } } });
  assert.equal(op.results.length, 0);
  await fails(alice, 'find_entities', { type: { $ne: 'x' } }, /type|string/i);
});

test('search: entities and relations, type filter', async () => {
  await call(alice, 'define_type', { name: 'knows', kind: 'relation', description: 'Knows about' });
  const a = await call(alice, 'create_entity', { type: 'note', summary: 'All about axolotls', content: { body: 'they regrow limbs' }, source: SRC });
  const b = await call(alice, 'create_entity', { type: 'note', summary: 'other', source: SRC });
  await call(alice, 'relate', { type: 'knows', from: a.key, to: b.key, summary: 'okapi connection', source: SRC });
  const s = await call(alice, 'search', { text: 'regrow' });
  assert.deepEqual(s.results.map((r) => r.key), [a.key]);
  assert.ok(!('content' in s.results[0]));
  assert.equal((await call(alice, 'search', { text: 'regrow', withContent: true })).results[0].content.body, 'they regrow limbs');
  assert.equal((await call(alice, 'search', { text: 'regrow', type: 'place' })).results.length, 0);
  assert.equal((await call(alice, 'search', { text: 'okapi' })).results.length, 0);
  assert.equal((await call(alice, 'search', { text: 'okapi', kind: 'relation' })).results.length, 1);
});

test('relate never updates silently; update_relation does, with a version', async () => {
  const a = await call(alice, 'create_entity', { type: 'note', summary: 'a', source: SRC });
  const b = await call(alice, 'create_entity', { type: 'note', summary: 'b', source: SRC });
  const r = await call(alice, 'relate', { type: 'knows', from: a.key, to: b.key, summary: 'first', content: { n: 1 }, source: SRC });
  assert.deepEqual([r.from, r.to], [a.key, b.key]);
  await fails(alice, 'relate', { type: 'knows', from: a.key, to: b.key, content: { n: 2 }, source: SRC }, /VERSION_CONFLICT/);
  const [{ relation, entity }] = (await call(alice, 'get_related', { key: a.key })).results;
  assert.equal(entity.key, b.key);
  assert.equal(relation.summary, 'first');
  assert.ok(!('content' in relation));
  assert.deepEqual((await call(alice, 'get_related', { key: a.key, withContent: true })).results[0].relation.content, { n: 1 });
  const u = await call(alice, 'update_relation', { key: r.key, expectedVersion: 1, content: { n: 2 }, source: SRC });
  assert.equal(u.version, 2);
  await fails(alice, 'update_relation', { key: r.key, expectedVersion: 1, content: { n: 3 }, source: SRC }, /VERSION_CONFLICT/);
  assert.equal((await call(alice, 'get_related', { key: a.key, direction: 'in' })).results.length, 0);
  assert.equal((await call(alice, 'get_related', { key: b.key, direction: 'in' })).results.length, 1);
  await fails(alice, 'relate', { type: 'knows', from: a.key, to: 'nope', source: SRC }, /NOT_FOUND/);
  await fails(alice, 'get_related', { key: 'nope' }, /NOT_FOUND/);
});

test('versions protect updates; errors carry codes', async () => {
  const e = await call(alice, 'create_entity', { type: 'note', summary: 's', content: { v: 1 }, source: SRC });
  const u = await call(alice, 'update_entity', { key: e.key, expectedVersion: 1, content: { v: 2 }, source: SRC });
  assert.equal(u.version, 2);
  assert.ok(!('content' in u));
  await fails(bob, 'update_entity', { key: e.key, expectedVersion: 1, content: { v: 3 }, source: SRC }, /^VERSION_CONFLICT: /);
  assert.deepEqual((await call(alice, 'get_entity', { key: e.key })).content, { v: 2 });
  await fails(alice, 'get_entity', { key: 'nope' }, /^NOT_FOUND: /);
  await fails(alice, 'create_entity', { type: 'ghost', summary: 's', source: SRC }, /^UNKNOWN_TYPE: .*note/);
  await fails(alice, 'create_entity', { type: 'note', summary: 'x'.repeat(201), source: SRC }, /summary|200/i);
});

test('moves, with cycle protection', async () => {
  const a = await call(alice, 'create_entity', { type: 'note', summary: 'a', source: SRC });
  const b = await call(alice, 'create_entity', { type: 'note', summary: 'b', parent: a.key, source: SRC });
  await fails(alice, 'move_entity', { key: a.key, expectedVersion: 1, parent: b.key, source: SRC }, /^CYCLE: /);
  const m = await call(alice, 'move_entity', { key: b.key, expectedVersion: 1, parent: null, source: SRC });
  assert.equal(m.parent, null);
  assert.equal(m.version, 2);
});

test('agent-defined types: schema enforced, unsafe rejected, list shows counts', async () => {
  const t = await call(alice, 'define_type', {
    name: 'person', kind: 'entity', description: 'A person',
    schema: { type: 'object', properties: { age: { type: 'number' } }, required: ['age'] },
  });
  assert.equal(t.version, 1);
  await fails(alice, 'create_entity', { type: 'person', summary: 'p', content: {}, source: SRC }, /^INVALID_CONTENT: /);
  await call(alice, 'create_entity', { type: 'person', summary: 'p', content: { age: 3 }, source: SRC });
  await fails(alice, 'define_type', { name: 'evil', kind: 'entity', description: 'x', schema: { pattern: '^(a+)+$' } }, /^INVALID_SCHEMA: .*pattern/);
  await fails(alice, 'define_type', { name: 'Bad Name', kind: 'entity', description: 'x' }, /^INVALID_TYPE: /);
  await call(alice, 'define_type', { name: 'owns', kind: 'relation', description: 'x', from: ['person'], to: ['place'] });
  const types = await call(alice, 'list_types', {});
  assert.equal(types.find((x) => x.name === 'person').count, 1);
  assert.ok((await call(alice, 'list_types', { kind: 'relation' })).every((x) => x.kind === 'relation'));
  const p = await call(alice, 'create_entity', { type: 'person', summary: 'q', content: { age: 4 }, source: SRC });
  const n = await call(alice, 'create_entity', { type: 'note', summary: 'n', source: SRC });
  await fails(alice, 'relate', { type: 'owns', from: p.key, to: n.key, source: SRC }, /^INVALID_RELATION: /);
});

test('history and restore_version', async () => {
  const e = await call(alice, 'create_entity', { type: 'note', summary: 'one', content: { v: 1 }, source: 'first' });
  await call(bob, 'update_entity', { key: e.key, expectedVersion: 1, summary: 'two', content: { v: 'bad' }, source: 'second' });
  const h = await call(alice, 'get_history', { kind: 'entity', key: e.key });
  assert.deepEqual(h.results.map((x) => x.version), [1]);
  assert.deepEqual(h.results[0].content, { v: 1 });
  assert.equal(h.results[0].source, 'first');
  const r = await call(alice, 'restore_version', { kind: 'entity', key: e.key, version: 1, expectedVersion: 2 });
  assert.equal(r.version, 3);
  assert.equal(r.summary, 'one');
  assert.deepEqual((await call(alice, 'get_entity', { key: e.key })).content, { v: 1 });
  await fails(alice, 'restore_version', { kind: 'entity', key: e.key, version: 99, expectedVersion: 3 }, /^NOT_FOUND: /);
});

test('remove, list_removals, restore_removal; relations too', async () => {
  const a = await call(alice, 'create_entity', {
    type: 'note', summary: 'to remove', source: SRC, children: [{ type: 'note', summary: 'kid' }],
  });
  const b = await call(alice, 'create_entity', { type: 'note', summary: 'stays', source: SRC });
  const r = await call(alice, 'relate', { type: 'knows', from: a.children[0].key, to: b.key, source: SRC });
  await fails(alice, 'remove_entity', { key: a.key, expectedVersion: 5 }, /^VERSION_CONFLICT: /);
  const res = await call(bob, 'remove_entity', { key: a.key, expectedVersion: 1 });
  assert.equal(res.entities, 2);
  assert.equal(res.relations, 1);
  await fails(alice, 'get_entity', { key: a.key }, /^NOT_FOUND: /);
  const listed = (await call(alice, 'list_removals', {})).results.find((x) => x.id === res.removalId);
  assert.equal(listed.summary, 'to remove');
  assert.deepEqual(listed.by, { client: 'repl', id: 'bob' });
  assert.deepEqual(await call(alice, 'restore_removal', { removalId: res.removalId }), { entities: 2, relations: 1, skippedRelations: [] });
  assert.equal((await call(alice, 'get_entity', { key: a.key, depth: 1 })).children.length, 1);
  assert.equal((await call(alice, 'get_related', { key: b.key })).results.length, 1);
  await fails(alice, 'restore_removal', { removalId: res.removalId }, /^NOT_FOUND: /);

  const rr = await call(alice, 'remove_relation', { key: r.key, expectedVersion: 1 });
  assert.equal((await call(alice, 'get_related', { key: b.key })).results.length, 0);
  await call(alice, 'restore_removal', { removalId: rr.removalId });
  assert.equal((await call(alice, 'get_related', { key: b.key })).results.length, 1);
});

test('starting context: describes the tree, lists types, returns the full root memory', async () => {
  const ctx = await call(alice, 'get_starting_context', {});
  assert.match(ctx.treeOfKnowledge, /Tree of Knowledge/);
  assert.match(ctx.treeOfKnowledge, /table of contents/);
  assert.equal(ctx.rootMemory.type, 'agent_memory');
  assert.equal(ctx.rootMemory.parent, null);
  assert.deepEqual(ctx.rootMemory.content, { tableOfContents: [] });
  assert.equal(ctx.rootMemory.key, 'root_memory');
  assert.match(ctx.treeOfKnowledge, /key is always root_memory/);
  assert.equal((await call(alice, 'get_entity', { key: 'root_memory' })).summary, ctx.rootMemory.summary);
  assert.deepEqual(await tree.entities.getRootMemory().then((r) => r.key), 'root_memory');
  assert.equal(ctx.rootMemory.version, 1);
  assert.ok(!('searchText' in ctx.rootMemory));
  assert.ok(!('_id' in ctx.rootMemory));
  const mem = ctx.types.find((t) => t.name === 'agent_memory');
  assert.equal(mem.kind, 'entity');
  assert.equal(mem.count, 1);
  assert.ok(ctx.types.every((t) => !('schema' in t)), 'schemas stay in list_types, to keep this small');
  assert.ok(ctx.types.some((t) => t.name === 'note' && t.count > 0));
});

test('root memory: edited like any entity, seen by other sessions, has history', async () => {
  const { rootMemory: root } = await call(alice, 'get_starting_context', {});
  const toc = { tableOfContents: [{ topic: 'Sea life', summary: 'Notes on axolotls', keys: ['k'], searchTerms: ['axolotl'] }] };
  const u = await call(alice, 'update_entity', { key: root.key, expectedVersion: root.version, content: toc, source: SRC });
  assert.equal(u.version, root.version + 1);
  const seen = (await call(bob, 'get_starting_context', {})).rootMemory;
  assert.deepEqual(seen.content, toc);
  assert.equal(seen.key, root.key);
  assert.deepEqual(seen.updatedBy, { client: 'telegram', id: '100' });
  await fails(bob, 'update_entity', { key: root.key, expectedVersion: root.version, content: {}, source: SRC }, /^VERSION_CONFLICT: /);
  const h = await call(bob, 'get_history', { kind: 'entity', key: root.key });
  assert.deepEqual(h.results[0].content, { tableOfContents: [] });
  const r = await call(bob, 'restore_version', { kind: 'entity', key: root.key, version: 1, expectedVersion: u.version });
  assert.equal(r.parent, null);
  assert.deepEqual((await call(alice, 'get_starting_context', {})).rootMemory.content, { tableOfContents: [] });
  const hits = await call(alice, 'find_entities', { type: 'agent_memory', parent: null });
  assert.equal(hits.results.length, 1);
});

test('root memory: searchable by what it says', async () => {
  const { rootMemory: root } = await call(alice, 'get_starting_context', {});
  await call(alice, 'update_entity', {
    key: root.key, expectedVersion: root.version, content: { tableOfContents: [{ topic: 'quokka facts' }] }, source: SRC,
  });
  assert.deepEqual((await call(alice, 'search', { text: 'quokka' })).results.map((x) => x.key), [root.key]);
});

test('scheduled tasks: reserved, need an instruction, explained at the start', async () => {
  const ctx = await call(alice, 'get_starting_context', {});
  assert.ok(ctx.types.some((t) => t.name === 'scheduled_task' && t.kind === 'entity'));
  assert.match(ctx.treeOfKnowledge, /scheduled_task is a reserved entity type/);
  await fails(alice, 'define_type', { name: 'scheduled_task', kind: 'entity', description: 'x' }, /^INVALID_TYPE: .*reserved/);
  await fails(alice, 'create_entity', { type: 'scheduled_task', summary: 'no instruction', content: {}, source: SRC }, /^INVALID_CONTENT: /);
  const t = await call(alice, 'create_entity', { type: 'scheduled_task', summary: 'ok', content: { instruction: 'say hi' }, source: SRC });
  const found = await call(alice, 'find_entities', { type: 'scheduled_task', withContent: true });
  assert.ok(found.results.some((r) => r.key === t.key && r.content.instruction === 'say hi'));
  await call(alice, 'remove_entity', { key: t.key, expectedVersion: t.version });
});

test('scheduled tasks: hours are optional, whole hours from 0 to 23', async () => {
  const mk = (hours) => call(alice, 'create_entity', { type: 'scheduled_task', summary: `h ${hours}`, content: { instruction: 'x', hours }, source: SRC });
  for (const good of [[6], [0, 23], [6, 18]]) {
    const t = await mk(good);
    assert.deepEqual((await call(alice, 'get_entity', { key: t.key, withContent: true })).content?.hours ?? (await call(alice, 'find_entities', { type: 'scheduled_task', withContent: true })).results.find((r) => r.key === t.key).content.hours, good);
    await call(alice, 'remove_entity', { key: t.key, expectedVersion: t.version });
  }
  for (const bad of [[24], [-1], [6.5], ['6'], [], 6, '6']) {
    await fails(alice, 'create_entity', { type: 'scheduled_task', summary: 'bad', content: { instruction: 'x', hours: bad }, source: SRC }, /^INVALID_CONTENT: /);
  }
  const ctx = await call(alice, 'get_starting_context', {});
  assert.match(ctx.treeOfKnowledge, /hours from 0 to 23, weekdays as lowercase names/);
});

test('scheduled tasks: weekdays, monthDays and months, and dates that never come', async () => {
  const mk = (when) => raw(alice, 'create_entity', { type: 'scheduled_task', summary: 'when', content: { instruction: 'x', ...when }, source: SRC });
  for (const good of [
    { hours: [9], weekdays: ['monday', 'thursday'] },
    { hours: [8], monthDays: [1, 15] },
    { hours: [8], months: [3], monthDays: [15] },
    { hours: [0], months: [2], monthDays: [29] },
    { monthDays: [31] },
  ]) {
    const res = await mk(good);
    assert.ok(!res.isError, res.content[0].text);
    const t = JSON.parse(res.content[0].text);
    assert.deepEqual((await call(alice, 'get_entity', { key: t.key })).content, { instruction: 'x', ...good });
    await call(alice, 'remove_entity', { key: t.key, expectedVersion: t.version });
  }
  for (const bad of [
    { weekdays: ['Monday'] }, { weekdays: ['mon'] }, { weekdays: [1] }, { weekdays: [] }, { weekdays: 'monday' },
    { monthDays: [0] }, { monthDays: [32] }, { monthDays: [1.5] }, { monthDays: [] },
    { months: [0] }, { months: [13] }, { months: ['march'] }, { months: [] },
  ]) {
    await fails(alice, 'create_entity', { type: 'scheduled_task', summary: 'bad', content: { instruction: 'x', ...bad }, source: SRC }, /^INVALID_CONTENT: Content doesn't match/);
  }
  await fails(alice, 'create_entity', { type: 'scheduled_task', summary: 'bad', content: { instruction: 'x', months: [2], monthDays: [30] }, source: SRC }, /^INVALID_CONTENT: This task would never run/);
  await fails(alice, 'create_entity', { type: 'scheduled_task', summary: 'bad', content: { instruction: 'x', months: [4, 6, 9, 11], monthDays: [31] }, source: SRC }, /never run/);
  // An update is checked too.
  const t = await call(alice, 'create_entity', { type: 'scheduled_task', summary: 'ok', content: { instruction: 'x', months: [2], monthDays: [28] }, source: SRC });
  await fails(alice, 'update_entity', { key: t.key, expectedVersion: t.version, content: { instruction: 'x', months: [2], monthDays: [31] }, source: SRC }, /never run/);
  const { types } = await call(alice, 'get_starting_context', {});
  assert.match(types.find((x) => x.name === 'scheduled_task').description, /weekdays \("monday"\.\.\.\), monthDays \(1-31\) and months \(1-12\)/);
});

test('agent contexts: reserved, need text, tasks refer to one and can be found by it', async () => {
  const ctx = await call(alice, 'get_starting_context', {});
  assert.ok(ctx.types.some((t) => t.name === 'agent_context' && t.kind === 'entity'));
  assert.match(ctx.treeOfKnowledge, /agent_context is a reserved entity type/);
  await fails(alice, 'define_type', { name: 'agent_context', kind: 'entity', description: 'x' }, /^INVALID_TYPE: .*reserved/);
  await fails(alice, 'create_entity', { type: 'agent_context', summary: 'no text', content: {}, source: SRC }, /^INVALID_CONTENT: /);
  await fails(alice, 'create_entity', { type: 'agent_context', summary: 'empty', content: { text: '' }, source: SRC }, /^INVALID_CONTENT: /);
  const c = await call(alice, 'create_entity', { type: 'agent_context', summary: 'analyst', content: { text: 'You analyze.' }, source: SRC });
  for (const bad of [5, '', ['a']]) {
    await fails(alice, 'create_entity', { type: 'scheduled_task', summary: 'bad', content: { instruction: 'x', context: bad }, source: SRC }, /^INVALID_CONTENT: /);
  }
  const mk = (summary) => call(alice, 'create_entity', { type: 'scheduled_task', summary, content: { instruction: 'x', context: c.key }, source: SRC });
  const [a, b] = [await mk('a'), await mk('b')];
  const found = await call(alice, 'find_entities', { type: 'scheduled_task', where: { context: c.key } });
  assert.deepEqual(found.results.map((r) => r.key).sort(), [a.key, b.key].sort());
  for (const t of [a, b, c]) await call(alice, 'remove_entity', { key: t.key, expectedVersion: t.version });
});

test('agent skills: valid unique names, listed at the start, loaded by name and file', async () => {
  await fails(alice, 'define_type', { name: 'agent_skill', kind: 'entity', description: 'x' }, /^INVALID_TYPE: .*reserved/);
  const mk = (content) => call(alice, 'create_entity', { type: 'agent_skill', summary: `skill ${content.name}`, content, source: SRC });
  const base = { description: 'Writes haiku. Use for short poems.', instructions: 'Write a haiku. Read style.md first.' };
  for (const name of ['Haiku', 'two words', 'trailing-', '-leading', 'double--hyphen', 'under_score', 'a'.repeat(65), '']) {
    await fails(alice, 'create_entity', { type: 'agent_skill', summary: 'bad', content: { ...base, name }, source: SRC }, /^INVALID_CONTENT: /);
  }
  await fails(alice, 'create_entity', { type: 'agent_skill', summary: 'bad', content: { name: 'no-instructions', description: 'x' }, source: SRC }, /^INVALID_CONTENT: /);
  await fails(alice, 'create_entity', { type: 'agent_skill', summary: 'bad', content: { ...base, name: 'long-description', description: 'x'.repeat(1025) }, source: SRC }, /^INVALID_CONTENT: /);
  await fails(alice, 'create_entity', { type: 'agent_skill', summary: 'bad', content: { ...base, name: 'bad-file', files: { 'a.md': 5 } }, source: SRC }, /^INVALID_CONTENT: /);

  const haiku = await mk({ ...base, name: 'haiku-2', files: { 'style.md': 'Mention persimmons.', 'ref/seasons.md': 'Kigo list' } });
  const other = await mk({ name: 'summarize-news', description: 'Summarizes news in three bullets.', instructions: 'Three bullets.' });
  await fails(alice, 'create_entity', { type: 'agent_skill', summary: 'dup', content: { ...base, name: 'haiku-2' }, source: SRC }, /^DUPLICATE_SKILL: .*"haiku-2"/);
  await fails(bob, 'update_entity', { key: other.key, expectedVersion: other.version, content: { ...base, name: 'haiku-2' }, source: SRC }, /^DUPLICATE_SKILL: /);
  await fails(alice, 'update_entity', { key: other.key, expectedVersion: other.version, content: { ...base, name: 'Bad Name' }, source: SRC }, /^INVALID_CONTENT: /);

  const ctx = await call(bob, 'get_starting_context', {});
  assert.deepEqual(ctx.skills.filter((s) => ['haiku-2', 'summarize-news'].includes(s.name)), [
    { name: 'haiku-2', description: base.description },
    { name: 'summarize-news', description: 'Summarizes news in three bullets.' },
  ]);
  assert.ok(!JSON.stringify(ctx.skills).includes('Read style.md'), 'instructions stay out of the starting context');
  assert.match(ctx.treeOfKnowledge, /agent_skill is a reserved entity type/);
  assert.deepEqual((await call(bob, 'get_skill', {})).skills, ctx.skills);

  const loaded = await call(bob, 'get_skill', { name: 'haiku-2' });
  assert.deepEqual(loaded, { key: haiku.key, version: 1, name: 'haiku-2', description: base.description, instructions: base.instructions, files: ['style.md', 'ref/seasons.md'] });
  assert.deepEqual(await call(bob, 'get_skill', { name: 'haiku-2', file: 'style.md' }), { name: 'haiku-2', file: 'style.md', text: 'Mention persimmons.' });
  await fails(bob, 'get_skill', { name: 'haiku-2', file: 'nope.md' }, /^NOT_FOUND: .*Files: style.md, ref\/seasons.md/);
  await fails(bob, 'get_skill', { name: 'haiku-2', file: 'constructor' }, /^NOT_FOUND: /);
  await fails(bob, 'get_skill', { name: 'nope' }, /^NOT_FOUND: .*Skills: .*haiku-2/);
  await fails(bob, 'get_skill', { file: 'style.md' }, /name of the skill/);
  assert.deepEqual((await call(bob, 'get_skill', { name: 'summarize-news' })).files, []);

  // Changes show up on the next load, and a renamed skill frees its old name.
  const v2 = await call(alice, 'update_entity', { key: haiku.key, expectedVersion: 1, content: { ...base, name: 'haiku-3', instructions: 'New text.' }, source: SRC });
  assert.equal((await call(bob, 'get_skill', { name: 'haiku-3' })).instructions, 'New text.');
  await fails(bob, 'get_skill', { name: 'haiku-2' }, /^NOT_FOUND: /);
  const reuse = await mk({ ...base, name: 'haiku-2' });
  for (const t of [{ key: haiku.key, version: v2.version }, other, reuse]) await call(alice, 'remove_entity', { key: t.key, expectedVersion: t.version });
  // A removed skill's name can be used again.
  const again = await mk({ ...base, name: 'haiku-3' });
  await call(alice, 'remove_entity', { key: again.key, expectedVersion: again.version });
});

test('task runs: reserved, one per schedule, findable newest first and by task', async () => {
  const ctx = await call(alice, 'get_starting_context', {});
  assert.ok(ctx.types.some((t) => t.name === 'task_run' && t.kind === 'entity'));
  assert.match(ctx.treeOfKnowledge, /task_run is a reserved entity type/);
  await fails(alice, 'define_type', { name: 'task_run', kind: 'entity', description: 'x' }, /^INVALID_TYPE: .*reserved/);
  const mk = (task, scheduledFor, status = 'succeeded') => call(alice, 'create_entity', {
    type: 'task_run', summary: `${task} ${scheduledFor}`, content: { task, scheduledFor, status, result: `r ${scheduledFor}` }, source: SRC,
  });
  await fails(alice, 'create_entity', { type: 'task_run', summary: 'x', content: { task: 't', scheduledFor: 'h', status: 'nope' }, source: SRC }, /^INVALID_CONTENT: /);
  await fails(alice, 'create_entity', { type: 'task_run', summary: 'x', content: { status: 'running' }, source: SRC }, /^INVALID_CONTENT: /);
  await mk('t1', 'h1');
  await mk('t1', 'h2');
  await mk('t2', 'h1');
  await fails(alice, 'create_entity', { type: 'task_run', summary: 'again', content: { task: 't1', scheduledFor: 'h1', status: 'running' }, source: SRC }, /^DUPLICATE_RUN: /);
  const newest = await call(bob, 'find_entities', { type: 'task_run', newestFirst: true, withContent: true });
  assert.deepEqual(newest.results.map((r) => r.summary), ['t2 h1', 't1 h2', 't1 h1']);
  assert.equal(newest.results[0].content.result, 'r h1');
  const one = await call(bob, 'find_entities', { type: 'task_run', where: { task: 't1' }, newestFirst: true, limit: 1 });
  assert.deepEqual(one.results.map((r) => r.summary), ['t1 h2']);
  const oldest = await call(bob, 'find_entities', { type: 'task_run', limit: 1 });
  assert.equal(oldest.results[0].summary, 't1 h1');
  // Ordinary entities with the same content fields aren't constrained.
  await call(alice, 'create_entity', { type: 'note', summary: 'a', content: { task: 't1', scheduledFor: 'h1' }, source: SRC });
  await call(alice, 'create_entity', { type: 'note', summary: 'b', content: { task: 't1', scheduledFor: 'h1' }, source: SRC });
  // Other tests count all entities of no type, so tidy up.
  for (const r of newest.results) await call(alice, 'remove_entity', { key: r.key, expectedVersion: r.version });
});

test('root memory: cannot be removed, moved, duplicated or redefined', async () => {
  const { rootMemory: root } = await call(alice, 'get_starting_context', {});
  const other = await call(alice, 'create_entity', { type: 'note', summary: 'n', source: SRC });
  await fails(alice, 'remove_entity', { key: root.key, expectedVersion: root.version }, /^PROTECTED: /);
  await fails(alice, 'move_entity', { key: root.key, expectedVersion: root.version, parent: other.key, source: SRC }, /^PROTECTED: /);
  await fails(alice, 'create_entity', { type: 'agent_memory', summary: 'second root', source: SRC }, /^PROTECTED: /);
  await fails(alice, 'define_type', { name: 'agent_memory', kind: 'entity', description: 'x' }, /^INVALID_TYPE: .*reserved/);
  await fails(alice, 'define_type', { name: 'agent_memory', kind: 'relation', description: 'x' }, /^INVALID_TYPE: .*reserved/);
  assert.equal((await call(alice, 'find_entities', { type: 'agent_memory', parent: null })).results.length, 1);
  assert.equal((await call(alice, 'get_starting_context', {})).rootMemory.key, root.key);
});

test('child memories: created, read, moved between parents, removed and restored, never loose', async () => {
  const { rootMemory: root } = await call(alice, 'get_starting_context', {});
  const child = await call(alice, 'create_entity', {
    type: 'agent_memory', summary: 'Detail section', parent: root.key, content: { detail: 1 }, source: SRC,
    children: [{ type: 'agent_memory', summary: 'Deeper' }],
  });
  assert.equal(child.parent, root.key);
  const d = await call(alice, 'get_entity', { key: root.key, depth: 2 });
  assert.equal(d.children.find((c) => c.key === child.key).children[0].summary, 'Deeper');

  await fails(alice, 'move_entity', { key: child.key, expectedVersion: 1, parent: null, source: SRC }, /^PROTECTED: /);
  const holder = await call(alice, 'create_entity', { type: 'note', summary: 'holder', source: SRC });
  const moved = await call(alice, 'move_entity', { key: child.key, expectedVersion: 1, parent: holder.key, source: SRC });
  assert.equal(moved.parent, holder.key);
  await fails(alice, 'move_entity', { key: moved.key, expectedVersion: 2, parent: null, source: SRC }, /^PROTECTED: /);

  // A regular entity can still go to the root level, and under the root memory.
  const plain = await call(alice, 'move_entity', { key: holder.key, expectedVersion: 1, parent: root.key, source: SRC });
  assert.equal(plain.parent, root.key);
  const out = await call(alice, 'move_entity', { key: holder.key, expectedVersion: 2, parent: null, source: SRC });
  assert.equal(out.parent, null);

  const { removalId, entities } = await call(alice, 'remove_entity', { key: child.key, expectedVersion: 2 });
  assert.equal(entities, 2);
  await call(alice, 'restore_removal', { removalId });
  assert.equal((await call(alice, 'get_entity', { key: child.key, depth: 1 })).children.length, 1);
  assert.equal((await call(alice, 'find_entities', { type: 'agent_memory', parent: null })).results.length, 1);
});

test('provenance: each session is recorded, and can be traced', async () => {
  const a = await call(alice, 'create_entity', { type: 'place', summary: 'by alice', source: SRC });
  const u = await call(bob, 'update_entity', { key: a.key, expectedVersion: 1, summary: 'changed by bob', source: SRC });
  const read = await call(bob, 'get_entity', { key: u.key });
  assert.deepEqual(read.createdBy, { client: 'telegram', id: '100' });
  assert.deepEqual(read.updatedBy, { client: 'repl', id: 'bob' });
  const byBob = await call(alice, 'find_entities', { updatedBy: { client: 'repl', id: 'bob' }, limit: 100 });
  assert.ok(byBob.results.some((x) => x.key === a.key));
  assert.ok(await call(alice, 'get_session_info', {}));
  assert.deepEqual(await call(alice, 'get_session_info', {}), { client: 'telegram', id: '100' });
});

for (const [name, fn] of tests) {
  try {
    await fn();
    passed++;
    console.log(`ok    ${name}`);
  } catch (err) {
    failed++;
    console.log(`FAIL  ${name}\n      ${err.message.split('\n').slice(0, 8).join('\n      ')}`);
    if (err.stack) console.log(`      ${err.stack.split('\n').filter((l) => l.includes('mcp')).slice(0, 3).join('\n      ')}`);
  }
}

await alice.close();
await bob.close();
await tree.close();

// Startup: one root however many processes start at once, and restarts keep it.
const starts = await Promise.all(Array.from({ length: 6 }, () => TreeOfKnowledge({ uri, dbName: 'mcprace' })));
const rootKeys = new Set(await Promise.all(starts.map(async (t) => (await t.entities.getRootMemory()).key)));
assert.equal(rootKeys.size, 1, 'one root across simultaneous startups');
const found = await starts[0].entities.find({ type: 'agent_memory' });
assert.equal(found.length, 1);
await starts[0].entities.update([...rootKeys][0], { content: { kept: true }, source: 'test' });
await Promise.all(starts.map((t) => t.close()));
const restarted = await TreeOfKnowledge({ uri, dbName: 'mcprace' });
const again = await restarted.entities.getRootMemory();
assert.deepEqual(again.content, { kept: true });
assert.equal(again.version, 2);
assert.equal(again.source, 'test');
assert.equal((await restarted.types.list()).filter((t) => t.name === 'agent_memory').length, 1);
await restarted.close();
console.log('startup race and restart ok');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
