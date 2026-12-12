// The dispatcher's gori admin tools against a real gori server with admin agents. No model involved.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import gori from 'gori-server';
import { NamutgajiDispatcher } from '../src/namutgaji-dispatch.js';
import { tempDir } from './helpers.js';

const S = `${tempDir('t')}/`;
const dir = `${S}gori-admin`;
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const ok = (name) => { passed++; console.log(`ok    ${name}`); };

const certs = {};
for (const name of ['server', 'namu-repl', 'namu-telegram', 'helper']) {
  certs[name] = gori.generateCert(`${dir}/${name}`, name === 'server' ? { commonName: 'localhost', subjectAltNames: ['DNS:localhost'] } : {});
}
const registryPath = `${dir}/registry.json`;
const registry = new gori.Registry(registryPath).load();
registry.add({ fingerprint: certs['namu-repl'].fingerprint, name: 'namu-repl', networks: ['namu'], admin: true });
registry.add({ fingerprint: certs['namu-telegram'].fingerprint, name: 'namu-telegram', networks: ['namu'] });
registry.save();
const server = new gori.PubsubServer({ cert: fs.readFileSync(certs.server.certPath), key: fs.readFileSync(certs.server.keyPath), port: 18630, host: '127.0.0.1', registryPath });
await server.listen();
const URL_ = 'wss://localhost:18630';
const optionsFor = (name) => ({
  url: URL_, cert: fs.readFileSync(certs[name].certPath), key: fs.readFileSync(certs[name].keyPath), ca: fs.readFileSync(certs.server.certPath), fingerprint: certs[name].fingerprint,
});

async function toolsFor(name) {
  const dispatcher = new NamutgajiDispatcher(optionsFor(name), () => {});
  dispatcher.start(name);
  const turn = { fromReport: false };
  const tools = Object.fromEntries(dispatcher.tools({ client: 'repl', id: name }, turn).map((t) => [t.name, t]));
  const call = async (tool, args = {}) => {
    const res = await tools[tool].handler(args);
    return { isError: !!res.isError, text: res.content[0].text, json: res.isError ? null : JSON.parse(res.content[0].text) };
  };
  for (let i = 0; i < 50 && (await call('list_namutgajis')).isError; i++) await sleep(100);
  return { dispatcher, turn, call };
}

// An admin.
const admin = await toolsFor('namu-repl');
let r = await admin.call('gori_admin_methods');
assert.equal(r.json.admin, true);
assert.equal(r.json.network, 'namu');
assert.deepEqual(r.json.methods.map((m) => m.name).sort(), ['allow', 'disallow', 'group.join', 'group.leave', 'limit', 'list', 'register', 'show', 'unregister']);
assert.equal(r.json.methods.find((m) => m.name === 'register').input.required[0], 'name');
ok('gori_admin_methods: an admin sees gori\'s methods with their input schemas');

r = await admin.call('list_namutgajis');
assert.ok(!r.json.some((a) => a.name === 'gori'));
ok('list_namutgajis leaves gori out');

r = await admin.call('gori_admin', { method: 'list', input: {} });
assert.deepEqual(r.json.map((a) => [a.name, a.admin]).sort(), [['namu-repl', true], ['namu-telegram', false]]);
ok('gori_admin list works');

// What the manager hands back, in goriRegister.
const goriRegister = { name: 'pi.helper', fingerprint: certs.helper.fingerprint, allow: { from: ['namu-telegram', 'namu-repl'], call: [], send: [], publish: [] } };

admin.turn.fromReport = true;
r = await admin.call('gori_admin', { method: 'register', input: goriRegister });
assert.ok(r.isError); assert.match(r.text, /^NOT_FROM_A_REPORT: /);
r = await admin.call('gori_admin', { method: 'show', input: { agent: 'namu-telegram' } });
assert.ok(!r.isError, r.text);
assert.ok(!new gori.Registry(registryPath).load().getByName('pi.helper'));
ok('during a report turn: register refused, show still allowed, registry unchanged');
admin.turn.fromReport = false;

r = await admin.call('gori_admin', { method: 'register', input: {} });
assert.ok(r.isError); assert.match(r.text, /^INVALID_INPUT: /);
r = await admin.call('gori_admin', { method: 'register', input: goriRegister });
assert.ok(!r.isError, r.text);
assert.equal(r.json.name, 'pi.helper');
assert.deepEqual(r.json.rules.from, ['namu-telegram', 'namu-repl']);
assert.deepEqual([r.json.rules.call, r.json.rules.send, r.json.rules.publish], [[], [], []]);
assert.equal(r.json.registeredBy, certs['namu-repl'].fingerprint);
const helper = await new gori.PubsubClient({ ...optionsFor('helper'), fingerprint: undefined }).connect();
assert.equal(helper.name, 'pi.helper');
await helper.close();
ok('register with the manager\'s goriRegister: registered with only the callers allowed in, and it can connect');

r = await admin.call('gori_admin', { method: 'register', input: goriRegister });
assert.ok(r.isError); assert.match(r.text, /^ALREADY_REGISTERED: /);
r = await admin.call('gori_admin', { method: 'allow', input: { agent: 'namu-repl', kind: 'publish', patterns: ['x'] } });
assert.ok(r.isError); assert.match(r.text, /^FORBIDDEN: /);
r = await admin.call('gori_admin', { method: 'nope', input: {} });
assert.ok(r.isError); assert.match(r.text, /^METHOD_NOT_FOUND: /);
ok('gori\'s own refusals come back with their codes: ALREADY_REGISTERED, FORBIDDEN, METHOD_NOT_FOUND');

r = await admin.call('gori_admin', { method: 'unregister', input: { agent: 'pi.helper' } });
assert.equal(r.json.deleted, true);
ok('unregister');

// A non-admin, and admin status granted while it's connected.
const other = await toolsFor('namu-telegram');
r = await other.call('gori_admin_methods');
assert.equal(r.json.admin, false);
r = await other.call('gori_admin', { method: 'list', input: {} });
assert.ok(r.isError); assert.match(r.text, /^NOT_ADMIN: You aren't an admin of the gori network namu/);
ok('a non-admin: gori_admin_methods says so, and gori_admin fails with NOT_ADMIN');

const reg = new gori.Registry(registryPath).load();
reg.setAdmin('namu-telegram', true);
reg.save();
let granted = false;
for (let i = 0; i < 50 && !granted; i++) {
  await sleep(200);
  granted = (await other.call('gori_admin_methods')).json.admin;
}
assert.ok(granted);
assert.ok(!(await other.call('gori_admin', { method: 'list', input: {} })).isError);
ok('admin granted while connected: the same session can use gori_admin at once');

await admin.dispatcher.close();
await other.dispatcher.close();
await server.close();
console.log(`\n${passed} passed`);
process.exit(0);
