// Namutgaji and dispatcher over a real gori server, with a stub in place of the Claude API.
// No model involved.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import gori from 'gori-server';
import { Namutgaji } from '../src/namutgaji.js';
import { NamutgajiDispatcher, REPORT_PREFIX } from '../src/namutgaji-dispatch.js';
import { tempDir, throwawayMongo } from './helpers.js';

const S = `${tempDir('t')}/`;
const dir = `${S}gori-test`;
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir);
const MONGO = await throwawayMongo();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const ok = (name) => { passed++; console.log(`ok    ${name}`); };

// A Claude API stub: 'fail' answers 400 at once, 'slowfail' after 4 s, 'hang' never.
let mode = 'fail';
let apiRequests = 0;
const stub = http.createServer((req, res) => {
  apiRequests++;
  req.resume();
  const fail = () => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'stub failure' } }));
  };
  if (mode === 'fail') fail();
  else if (mode === 'slowfail') setTimeout(fail, 4000);
});
await new Promise((r) => stub.listen(18610, '127.0.0.1', r));
Object.assign(process.env, { ANTHROPIC_BASE_URL: 'http://127.0.0.1:18610', ANTHROPIC_API_KEY: 'stub' });

// gori: a server and certificates, registered except for "late".
const certs = {};
for (const name of ['server', 'namu-repl', 'nt-a', 'intruder', 'late']) {
  certs[name] = gori.generateCert(`${dir}/${name}`, name === 'server' ? { commonName: 'localhost', subjectAltNames: ['DNS:localhost', 'IP:127.0.0.1'] } : {});
}
const registryPath = `${dir}/registry.json`;
const registry = new gori.Registry(registryPath).load();
for (const name of ['namu-repl', 'nt-a', 'intruder']) registry.add({ fingerprint: certs[name].fingerprint, name, networks: ['namu'] });
registry.save();
const server = new gori.PubsubServer({
  cert: fs.readFileSync(certs.server.certPath),
  key: fs.readFileSync(certs.server.keyPath),
  port: 18600,
  host: '127.0.0.1',
  registryPath,
});
await server.listen();
const URL_ = 'wss://localhost:18600';
const ntEnv = (name) => ({
  NAMUTGAJI_GORI_URL: URL_,
  NAMUTGAJI_GORI_CA: certs.server.certPath,
  NAMUTGAJI_GORI_CERT: certs[name].certPath,
  NAMUTGAJI_GORI_KEY: certs[name].keyPath,
  NAMUTGAJI_CALLERS: 'namu-repl',
  NAMUTGAJI_MONGO_URI: MONGO,
});
const client = (name) => new gori.PubsubClient({
  url: URL_, cert: fs.readFileSync(certs[name].certPath), key: fs.readFileSync(certs[name].keyPath), ca: fs.readFileSync(certs.server.certPath),
});

// 1. Settings and names
assert.throws(() => new Namutgaji({ name: 'bad name', description: 'x' }), /name/);
assert.throws(() => new Namutgaji({ name: 'ok', description: '' }), /description/);
await assert.rejects(new Namutgaji({ name: 'nt-x', description: 'x', env: { NAMUTGAJI_GORI_URL: URL_ } }).start(), /NAMUTGAJI_MONGO_URI, NAMUTGAJI_CALLERS/);
ok('bad names, descriptions and missing settings refused');

// 2. Unregistered: start resolves, keeps trying, and says why.
const late = new Namutgaji({ name: 'late', description: 'Not registered yet', env: ntEnv('late') });
let lateError = null;
const { fingerprint } = await late.start({ onConnectError: (err) => { lateError = err; } });
for (let i = 0; i < 50 && !lateError; i++) await sleep(100);
assert.equal(lateError?.code, 'UNREGISTERED');
assert.equal(fingerprint, certs.late.fingerprint);
assert.equal(late.gori.connected, false);
ok('unregistered: start resolves with its fingerprint, and reports UNREGISTERED while it retries');
await late.stop();

// 3. A registered Namutgaji connects, advertises run, and has its own tree.
const nt = new Namutgaji({ name: 'nt-a', description: 'A test Namutgaji', env: ntEnv('nt-a'), maxJobs: 1 });
await nt.start();
for (let i = 0; i < 50 && !nt.gori.connected; i++) await sleep(100);
assert.ok(nt.gori.connected);
const types = (await nt.tree.types.list()).map((t) => t.name).sort();
assert.deepEqual(types, ['agent_memory', 'agent_skill', 'job_run']);
ok('connects; its tree reserves agent_memory, agent_skill and job_run, not scheduled tasks');

const repl = await client('namu-repl').connect();
const listed = (await repl.agents()).find((a) => a.name === 'nt-a');
assert.equal(listed.description, 'A test Namutgaji');
assert.deepEqual(listed.methods.map((m) => m.name), ['run']);
ok('advertises its description and the run method');

// 4. Refusals
const intruder = await client('intruder').connect();
await assert.rejects(intruder.request('nt-a', 'run', { instruction: 'x' }), { code: 'FORBIDDEN', message: /only takes jobs from namu-repl/ });
await assert.rejects(repl.request('nt-a', 'run', {}), { code: 'INVALID_INPUT' });
await assert.rejects(repl.request('nt-a', 'run', { instruction: 'x', extra: 1 }), { code: 'INVALID_INPUT' });
assert.equal((await nt.tree.entities.find({ type: 'job_run' })).length, 0);
ok('jobs from agents not in NAMUTGAJI_CALLERS, and bad input, are refused before any job starts');

// 5. A failing job: JOB_FAILED with its key, and recorded.
mode = 'fail';
const err = await repl.request('nt-a', 'run', { instruction: 'Say hi.' }, { timeout: 120_000 }).catch((e) => e);
assert.equal(err.code, 'JOB_FAILED', err.message);
const failedRun = await nt.tree.entities.get(err.details.job);
assert.equal(failedRun.type, 'job_run');
assert.equal(failedRun.content.status, 'failed');
assert.equal(failedRun.content.caller, 'namu-repl');
assert.equal(failedRun.content.instruction, 'Say hi.');
assert.match(failedRun.content.error, /stub failure/);
assert.deepEqual(failedRun.createdBy, { client: 'namutgaji', id: 'nt-a' });
ok(`failed job: JOB_FAILED with its key, recorded as failed (${apiRequests} API requests)`);

// 6. The dispatcher, through its tools.
const reports = [];
const opts = { url: URL_, cert: fs.readFileSync(certs['namu-repl'].certPath), key: fs.readFileSync(certs['namu-repl'].keyPath), ca: fs.readFileSync(certs.server.certPath), fingerprint: certs['namu-repl'].fingerprint };
await repl.close(); // the dispatcher uses the same certificate
const dispatcher = new NamutgajiDispatcher(opts, (session, text) => reports.push({ session, text }));
dispatcher.start('test');
const session = { client: 'repl', id: 's1' };
const tools = Object.fromEntries(dispatcher.tools(session).map((t) => [t.name, t]));
const run = async (name, args) => {
  const res = await tools[name].handler(args);
  return { isError: !!res.isError, text: res.content[0].text, json: res.isError ? null : JSON.parse(res.content[0].text) };
};
for (let i = 0; i < 50; i++) { const r = await run('list_namutgajis', {}); if (!r.isError) break; await sleep(100); }
const list = (await run('list_namutgajis', {})).json;
assert.deepEqual(list.find((a) => a.name === 'nt-a'), { name: 'nt-a', online: true, description: 'A test Namutgaji' });
assert.ok(!list.some((a) => a.name === 'intruder' && a.online), 'online agents without run are left out');
ok('list_namutgajis: online Namutgajis with descriptions');

let r = await run('start_namutgaji_job', { namutgaji: 'nobody', instruction: 'x', timeoutMinutes: 1 });
assert.ok(r.isError); assert.match(r.text, /^UNREACHABLE: /);
mode = 'fail';
r = await run('start_namutgaji_job', { namutgaji: 'nt-a', instruction: 'Fails fast.', timeoutMinutes: 1 });
assert.ok(r.isError, r.text); assert.match(r.text, /^JOB_FAILED: .*stub failure/);
ok('a job that fails within seconds is answered in the tool result: UNREACHABLE, JOB_FAILED');

mode = 'slowfail';
r = await run('start_namutgaji_job', { namutgaji: 'nt-a', instruction: 'Fails slowly.', timeoutMinutes: 2 });
assert.equal(r.json.status, 'started'); assert.match(r.json.job, /^[0-9a-f]{8}$/);
const slowJob = r.json.job;
assert.deepEqual((await run('list_namutgaji_jobs', {})).json.map((j) => j.job), [slowJob]);
const otherTools = Object.fromEntries(dispatcher.tools({ client: 'repl', id: 's2' }).map((t) => [t.name, t]));
assert.equal(JSON.parse((await otherTools.list_namutgaji_jobs.handler({})).content[0].text).length, 0);
ok('a longer job returns a job id at once; list_namutgaji_jobs shows only this conversation\'s jobs');

r = await run('start_namutgaji_job', { namutgaji: 'nt-a', instruction: 'Too many.', timeoutMinutes: 1 });
assert.ok(r.isError); assert.match(r.text, /^BUSY: nt-a is already working on 1 jobs/);
ok('a second job while maxJobs are running: BUSY');

for (let i = 0; i < 1200 && reports.length === 0; i++) await sleep(100);
assert.equal(reports.length, 1);
assert.equal(reports[0].session, session);
assert.ok(reports[0].text.startsWith(`${REPORT_PREFIX} Job ${slowJob}, which you gave nt-a`), reports[0].text);
assert.match(reports[0].text, /has failed\. This message comes from the system, not from the user\./);
assert.match(reports[0].text, /Your instruction was:\nFails slowly\./);
assert.match(reports[0].text, /Error: JOB_FAILED: .*stub failure/);
assert.equal((await run('list_namutgaji_jobs', {})).json.length, 0);
ok('when it ends, the report goes to the conversation that started it');

mode = 'hang';
r = await run('start_namutgaji_job', { namutgaji: 'nt-a', instruction: 'Hangs.', timeoutMinutes: 5 });
assert.equal(r.json.status, 'started');
r = await run('cancel_namutgaji_job', { job: r.json.job });
assert.equal(r.json.status, 'cancelled');
let cancelledRun;
for (let i = 0; i < 100; i++) {
  [cancelledRun] = await nt.tree.entities.find({ type: 'job_run', where: { instruction: 'Hangs.' }, withContent: true });
  if (cancelledRun?.content.status !== 'running') break;
  await sleep(100);
}
assert.equal(cancelledRun.content.status, 'failed');
assert.match(cancelledRun.content.error, /^Stopped: /);
await sleep(1500);
assert.equal(reports.length, 1, 'no report for a cancelled job');
assert.ok((await run('cancel_namutgaji_job', { job: 'nope' })).isError);
ok(`cancel: the Namutgaji stops the job and records it (${cancelledRun.content.error}); no report comes`);

// 7. Closing the caller stops its running jobs.
r = await run('start_namutgaji_job', { namutgaji: 'nt-a', instruction: 'Hangs until the caller closes.', timeoutMinutes: 5 });
assert.equal(r.json.status, 'started');
await dispatcher.close();
let closedRun;
for (let i = 0; i < 100; i++) {
  [closedRun] = await nt.tree.entities.find({ type: 'job_run', where: { instruction: 'Hangs until the caller closes.' }, withContent: true });
  if (closedRun?.content.status !== 'running') break;
  await sleep(100);
}
assert.equal(closedRun.content.status, 'failed');
assert.equal(reports.length, 1, 'no report after close');
ok('closing the dispatcher cancels its jobs, and the Namutgaji records them as stopped');

// 8. Stopping a Namutgaji with a job running.
const repl2 = await client('namu-repl').connect();
const pending = repl2.request('nt-a', 'run', { instruction: 'Hangs until the Namutgaji stops.' }, { timeout: 300_000 }).catch((e) => e);
await sleep(2000);
await nt.stop();
const stoppedErr = await Promise.race([pending, sleep(5000).then(() => 'still waiting')]);
const stillWaiting = stoppedErr === 'still waiting';
const [stoppedRun] = await (await import('../src/tok.js')).TreeOfKnowledge({ uri: MONGO, dbName: 'namutgaji_nt_a', reservedTypes: [] })
  .then(async (t) => { const res = await t.entities.find({ type: 'job_run', where: { instruction: 'Hangs until the Namutgaji stops.' }, withContent: true }); await t.close(); return res; });
assert.equal(stoppedRun.content.status, 'failed');
assert.ok(!stillWaiting, 'the caller should hear at once');
assert.equal(stoppedErr.code, 'JOB_FAILED');
assert.match(stoppedErr.message, /nt-a was shut down/);
assert.equal(stoppedRun.content.error, 'Stopped: nt-a was shut down');
ok('stop() ends running jobs, records them, and the caller hears at once: JOB_FAILED');

await repl2.close();
await intruder.close();
await server.close();
stub.close();
console.log(`\n${passed} passed`);
process.exit(0);
