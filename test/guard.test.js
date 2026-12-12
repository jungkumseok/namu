// Scheduled tasks, contexts and skills can only be created, changed or restored
// from chat: not by a scheduled run, and not while handling a Namutgaji report.
// Through the real MCP tools, as the model calls them. No model.
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { guardFor } from '../src/guard.js';
import { buildMcpServer } from '../src/mcp.js';
import { TreeOfKnowledge } from '../src/tok.js';
import { throwawayMongo } from './helpers.js';

const tree = await TreeOfKnowledge({ uri: await throwawayMongo(), dbName: 'guardtest' });

// A session's tools, as agent.js builds them, with its turn.
async function connect(client, id) {
  const turn = { fromReport: false };
  const server = buildMcpServer({ client, id }, tree, { guard: guardFor(client, turn) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(a);
  const mcp = new Client({ name: 'test', version: '1' });
  await mcp.connect(b);
  const call = async (name, args) => {
    const res = await mcp.callTool({ name, arguments: args });
    const text = res.content[0].text;
    return { isError: Boolean(res.isError), text, json: res.isError ? null : JSON.parse(text) };
  };
  return { turn, call };
}

const source = 'test';
const task = { type: 'scheduled_task', summary: 'Daily news', content: { instruction: 'Summarize the news', hours: [7] }, source };
const context = { type: 'agent_context', summary: 'Context', content: { text: 'Some background' }, source };
const skill = { type: 'agent_skill', summary: 'A skill', content: { name: 'haiku', description: 'Write haiku', instructions: 'Five, seven, five.' }, source };

const chat = await connect('telegram', '100');
const background = await connect('background', 'run-1');
let passed = 0;
const ok = (name) => { passed++; console.log(`ok    ${name}`); };

// From chat, everything works as before.
const chatTask = (await chat.call('create_entity', task)).json;
const chatContext = (await chat.call('create_entity', context)).json;
const chatSkill = (await chat.call('create_entity', skill)).json;
assert.ok(chatTask.key && chatContext.key && chatSkill.key);
assert.equal((await chat.call('update_entity', { key: chatTask.key, expectedVersion: 1, content: { ...task.content, hours: [8] }, source })).json.version, 2);
ok('chat: creates and changes scheduled tasks, contexts and skills');

// A scheduled run: refused, whichever way it tries.
for (const spec of [task, context, skill]) {
  const res = await background.call('create_entity', spec);
  assert.ok(res.isError);
  assert.match(res.text, new RegExp(`^NOT_IN_A_SCHEDULED_RUN: A scheduled run can't create, change or restore a ${spec.type}`));
}
const memory = { type: 'agent_memory', summary: 'Notes', parent: 'root_memory', source };
let res = await background.call('create_entity', { ...memory, children: [{ ...skill, source: undefined }] });
assert.match(res.text, /^NOT_IN_A_SCHEDULED_RUN/);
assert.equal((await tree.as({ client: 't', id: 't' }).entities.find({ type: 'agent_memory', where: {} })).filter((e) => e.summary === 'Notes').length, 0, 'all or nothing');
assert.match((await background.call('update_entity', { key: chatContext.key, expectedVersion: 1, content: { text: 'Planted' }, source })).text, /^NOT_IN_A_SCHEDULED_RUN/);
assert.match((await background.call('move_entity', { key: chatSkill.key, expectedVersion: 1, parent: 'root_memory', source })).text, /^NOT_IN_A_SCHEDULED_RUN/);
assert.match((await background.call('restore_version', { kind: 'entity', key: chatTask.key, version: 1, expectedVersion: 2 })).text, /^NOT_IN_A_SCHEDULED_RUN/);
assert.ok(!(await background.call('create_entity', memory)).isError, 'other types are fine');
ok('scheduled run: create (also nested, all or nothing), update, move and restore_version are refused; other types are fine');

// Removing is allowed, since it can be undone, but bringing a task back isn't.
const removal = (await background.call('remove_entity', { key: chatTask.key, expectedVersion: 2 })).json;
assert.equal(removal.entities, 1);
assert.match((await background.call('restore_removal', { removalId: removal.removalId })).text, /^NOT_IN_A_SCHEDULED_RUN/);
assert.equal((await chat.call('restore_removal', { removalId: removal.removalId })).json.entities, 1);
ok('scheduled run: may remove a task, but not restore it; chat can');

// A report turn in chat: refused while it lasts, allowed again after.
chat.turn.fromReport = true;
res = await chat.call('create_entity', task);
assert.match(res.text, /^NOT_FROM_A_REPORT: A scheduled_task can't be created, changed or restored while handling a Namutgaji report/);
assert.match((await chat.call('update_entity', { key: chatSkill.key, expectedVersion: 1, summary: 'Changed', source })).text, /^NOT_FROM_A_REPORT/);
assert.ok(!(await chat.call('create_entity', memory)).isError);
chat.turn.fromReport = false;
assert.ok(!(await chat.call('update_entity', { key: chatSkill.key, expectedVersion: 1, summary: 'Changed', source })).isError);
ok('report turn: tasks, contexts and skills are refused; the next turn from the user is allowed');

await tree.close();
console.log(`\n${passed} passed`);
process.exit(0);
