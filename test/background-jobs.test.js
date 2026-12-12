// Namutgaji jobs from scheduled runs: the background tools, and the records of how jobs end.
// Real gori server, fake Namutgaji, throwaway MongoDB. No model. Runs inside with-rs.sh.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import gori from 'gori-server';
import { TASK_NOTES } from '../src/mcp.js';
import { NamutgajiDispatcher, outcomeOf } from '../src/namutgaji-dispatch.js';
import { recordJobs, updateRun } from '../src/task-jobs.js';
import { TreeOfKnowledge } from '../src/tok.js';
import { tempDir, throwawayMongo } from './helpers.js';

const S = `${tempDir('t')}/`;
const dir = `${S}bg-jobs`;
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const ok = (n) => { passed++; console.log(`ok    ${n}`); };

const certs = {};
for (const name of ['server', 'namu-tasks', 'nt.worker']) certs[name] = gori.generateCert(`${dir}/${name}`, name === 'server' ? { commonName: 'localhost', subjectAltNames: ['DNS:localhost'] } : {});
const registryPath = `${dir}/registry.json`;
const registry = new gori.Registry(registryPath).load();
// An admin on purpose: background runs must not get gori_admin even so.
registry.add({ fingerprint: certs['namu-tasks'].fingerprint, name: 'namu-tasks', networks: ['namu'], admin: true });
registry.add({ fingerprint: certs['nt.worker'].fingerprint, name: 'nt.worker', networks: ['namu'] });
registry.save();
const server = new gori.PubsubServer({ cert: fs.readFileSync(certs.server.certPath), key: fs.readFileSync(certs.server.keyPath), port: 18650, host: '127.0.0.1', registryPath });
await server.listen();
const opts = (name) => ({ url: 'wss://localhost:18650', cert: fs.readFileSync(certs[name].certPath), key: fs.readFileSync(certs[name].keyPath), ca: fs.readFileSync(certs.server.certPath) });

// A fake Namutgaji: "quick" answers at once, "slow" after 6 s, "hang" until cancelled.
const worker = new gori.PubsubClient({ ...opts('nt.worker'), description: 'A test worker' });
worker.handle('run', async ({ instruction }, ctx) => {
  if (instruction.startsWith('slow')) await sleep(6000);
  if (instruction.startsWith('hang')) await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
  return { job: `remote-${instruction.split(' ')[0]}`, result: `done: ${instruction}` };
});
await worker.connect();

const MONGO = await throwawayMongo();
const tree = await TreeOfKnowledge({ uri: MONGO, dbName: 'bgtest' });
const tok = tree.as({ client: 'background', id: 'task-loop' });
const dispatcher = new NamutgajiDispatcher({ ...opts('namu-tasks'), fingerprint: certs['namu-tasks'].fingerprint }, null, { onJob: recordJobs(tok) });
dispatcher.start('test');

// A task and a run, as task-loop.js makes them.
const task = await tok.entities.create({ type: 'scheduled_task', summary: 'Daily check', content: { instruction: 'Ask nt.worker', hours: [6] }, source: 't' });
async function newRun() {
  return tok.entities.create({ type: 'task_run', summary: 'run', content: { task: task.key, scheduledFor: new Date().toISOString() + Math.random(), status: 'running', startedAt: new Date().toISOString() }, source: 't' });
}
function toolsFor(session) {
  const tools = Object.fromEntries(dispatcher.tools(session, { fromReport: false }).map((t) => [t.name, t]));
  return {
    names: Object.keys(tools).sort(),
    call: async (name, args = {}) => {
      const res = await tools[name].handler(args);
      return { isError: !!res.isError, text: res.content[0].text, json: res.isError ? null : JSON.parse(res.content[0].text) };
    },
  };
}
const reportsFor = (where) => tok.entities.find({ type: 'namutgaji_report', where, withContent: true });
async function waitFor(check, ms = 20_000) {
  for (let i = 0; i < ms / 100; i++) {
    const value = await check();
    if (value) return value;
    await sleep(100);
  }
  throw new Error('timed out waiting');
}

// 1. Which tools a scheduled run gets.
let run = await newRun();
const bg = toolsFor({ client: 'background', id: run.key });
assert.deepEqual(bg.names, ['cancel_namutgaji_job', 'list_namutgaji_jobs', 'list_namutgajis', 'start_namutgaji_job']);
assert.ok(toolsFor({ client: 'telegram', id: '1' }).names.includes('gori_admin'));
assert.match(dispatcher.promptFor('background'), /gori_admin isn't available here/);
assert.doesNotMatch(dispatcher.promptFor('background'), /gori_admin_methods/);
assert.ok(TASK_NOTES.some((note) => note.startsWith('namutgaji_report is a reserved entity type')));
assert.ok((await tree.types.list()).some((t) => t.name === 'namutgaji_report'));
ok('a scheduled run gets the four job tools and no gori_admin, even though its gori identity is an admin');

await waitFor(async () => !(await bg.call('list_namutgajis')).isError);
assert.deepEqual((await bg.call('list_namutgajis')).json, [{ name: 'nt.worker', online: true, description: 'A test worker' }]);
ok('list_namutgajis works in a scheduled run');

// 2. A quick job is answered inside the run, and still recorded.
let r = await bg.call('start_namutgaji_job', { namutgaji: 'nt.worker', instruction: 'quick one', timeoutMinutes: 5, waitMinutes: 1 });
assert.equal(r.json.finished, true); assert.equal(r.json.result, 'done: quick one'); assert.equal(r.json.namutgajiJob, 'remote-quick');
let [quick] = await reportsFor({ job: r.json.job });
assert.equal(quick.content.status, 'succeeded'); assert.equal(quick.content.taskRun, run.key); assert.equal(quick.content.task, task.key);
ok('a job that ends within waitMinutes is answered in the run, and recorded as a namutgaji_report');

// 3. A slow job outlives its run: the report is stored and linked to the run.
r = await bg.call('start_namutgaji_job', { namutgaji: 'nt.worker', instruction: 'slow job\nwith two lines', timeoutMinutes: 5, waitMinutes: 0 });
assert.equal(r.json.status, 'started');
const slowJob = r.json.job;
let current = await tok.entities.get(run.key);
assert.deepEqual(current.content.namutgajiJobs.find((j) => j.job === slowJob).status, 'running');
// The run ends while the job is still going, as task-loop.js's finishRun does.
await updateRun(tok, run.key, (content) => ({ ...content, status: 'succeeded', result: 'Run reply', finishedAt: new Date().toISOString() }), 't');
const [slow] = await waitFor(async () => { const found = await reportsFor({ job: slowJob }); return found.length ? found : null; });
assert.deepEqual(
  { job: slow.content.job, namutgaji: slow.content.namutgaji, status: slow.content.status, result: slow.content.result, remoteJob: slow.content.remoteJob, task: slow.content.task, taskRun: slow.content.taskRun, instruction: slow.content.instruction },
  { job: slowJob, namutgaji: 'nt.worker', status: 'succeeded', result: 'done: slow job\nwith two lines', remoteJob: 'remote-slow', task: task.key, taskRun: run.key, instruction: 'slow job\nwith two lines' },
);
assert.ok(Date.parse(slow.content.finishedAt) - Date.parse(slow.content.startedAt) >= 5000);
assert.match(slow.summary, /^Namutgaji job \w+ for nt\.worker, succeeded: slow job$/);
current = await waitFor(async () => { const c = await tok.entities.get(run.key); return c.content.namutgajiJobs.find((j) => j.job === slowJob).report ? c : null; });
assert.equal(current.content.status, 'succeeded'); assert.equal(current.content.result, 'Run reply');
assert.deepEqual(current.content.namutgajiJobs.find((j) => j.job === slowJob), { job: slowJob, namutgaji: 'nt.worker', status: 'succeeded', startedAt: slow.content.startedAt, finishedAt: slow.content.finishedAt, report: slow.key });
ok('a report that arrives after the run ended is stored as namutgaji_report and linked from the run\'s namutgajiJobs, without undoing the run\'s own result');

// 4. An offline Namutgaji: a clean failure, recorded the same way.
run = await newRun();
const bg2 = toolsFor({ client: 'background', id: run.key });
r = await bg2.call('start_namutgaji_job', { namutgaji: 'nt.offline', instruction: 'anyone there?', timeoutMinutes: 5, waitMinutes: 1 });
assert.ok(r.isError); assert.match(r.text, /^UNREACHABLE: /);
const [offline] = await reportsFor({ namutgaji: 'nt.offline' });
assert.equal(offline.content.status, 'failed'); assert.match(offline.content.error, /^UNREACHABLE: /); assert.equal(offline.content.taskRun, run.key);
current = await tok.entities.get(run.key);
assert.equal(current.content.namutgajiJobs[0].status, 'failed'); assert.equal(current.content.namutgajiJobs[0].report, offline.key);
ok('an offline Namutgaji: the tool fails with UNREACHABLE, and a failed namutgaji_report is linked to the run');

// 5. Cancelled and timed-out jobs.
r = await bg2.call('start_namutgaji_job', { namutgaji: 'nt.worker', instruction: 'hang until cancelled', timeoutMinutes: 5, waitMinutes: 0 });
assert.equal((await bg2.call('cancel_namutgaji_job', { job: r.json.job })).json.status, 'cancelled');
const [cancelled] = await waitFor(async () => { const found = await reportsFor({ job: r.json.job }); return found.length ? found : null; });
assert.equal(cancelled.content.status, 'cancelled'); assert.equal(cancelled.content.error, 'Cancelled with cancel_namutgaji_job');
const timedOut = outcomeOf({ id: 'j', namutgaji: 'n', instruction: 'i', startedAt: Date.now() }, { error: Object.assign(new Error('request "run" to "n" timed out after 60000 ms'), { code: 'TIMEOUT' }) });
assert.equal(timedOut.status, 'timed_out'); assert.match(timedOut.error, /^TIMEOUT: /);
ok('cancelled jobs are recorded as cancelled, and a gori TIMEOUT as timed_out');

// 6. A job ending at the same moment as its run: neither write is lost.
for (let i = 0; i < 5; i++) {
  const raceRun = await newRun();
  const record = recordJobs(tok);
  const session = { client: 'background', id: raceRun.key };
  await record(session, { type: 'started', job: `race${i}`, namutgaji: 'nt.worker', instruction: 'x', startedAt: new Date().toISOString() });
  await Promise.all([
    updateRun(tok, raceRun.key, (content) => ({ ...content, status: 'succeeded', result: 'done' }), 't'),
    record(session, { type: 'ended', job: `race${i}`, namutgaji: 'nt.worker', instruction: 'x', status: 'succeeded', result: 'r', startedAt: new Date().toISOString(), finishedAt: new Date().toISOString() }),
  ]);
  const after = await tok.entities.get(raceRun.key);
  assert.equal(after.content.status, 'succeeded');
  assert.ok(after.content.namutgajiJobs[0].report);
}
ok('a run finishing at the same moment as its job keeps both writes, five times over');

// 7. Shutting down with a job running records it as cancelled before close() returns.
run = await newRun();
r = await toolsFor({ client: 'background', id: run.key }).call('start_namutgaji_job', { namutgaji: 'nt.worker', instruction: 'hang through shutdown', timeoutMinutes: 5, waitMinutes: 0 });
await dispatcher.close();
const [shutdown] = await reportsFor({ job: r.json.job });
assert.equal(shutdown.content.status, 'cancelled'); assert.match(shutdown.content.error, /shut down/);
ok('shutting down records running jobs as cancelled before close() returns');

await worker.close();
await server.close();
await tree.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} passed`);
process.exit(0);
