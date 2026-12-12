// namu setup (both roles) with piped answers, then doctor, then the manager it set up.
// Real gori server, throwaway MongoDB. No model.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import gori from 'gori-server';
import { TreeOfKnowledge } from '../src/tok.js';
import { tempDir, throwawayMongo } from './helpers.js';

const S = `${tempDir('t')}/`;
// NAMU_TEST_BIN tests an installed copy instead, such as $(npm prefix -g)/bin/namu.
const BIN = process.env.NAMU_TEST_BIN ?? new URL('../bin/namu.js', import.meta.url).pathname;
const dir = `${S}setup-e2e`;
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir);
const MONGO = await throwawayMongo();
let passed = 0;
const ok = (n) => { passed++; console.log(`ok    ${n}`); };

const server = gori.generateCert(`${dir}/server`, { commonName: 'localhost', subjectAltNames: ['DNS:localhost'] });
const registryPath = `${dir}/registry.json`;
new gori.Registry(registryPath).load().save();
const goriServer = new gori.PubsubServer({ cert: fs.readFileSync(server.certPath), key: fs.readFileSync(server.keyPath), port: 18700, host: '127.0.0.1', registryPath });
await goriServer.listen();
const URL_ = 'wss://localhost:18700';

function namu(home, args, answers = [], env = {}) {
  const child = spawn(process.execPath, [BIN, '--home', home, ...args], { env: { ...process.env, HOME: `${dir}/user-home`, ...env } });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  child.stdin.end(answers.join('\n') + '\n');
  const timer = setTimeout(() => child.kill(), 120_000);
  return new Promise((resolve) => child.on('exit', (code) => { clearTimeout(timer); resolve({ code, out }); }));
}
fs.mkdirSync(`${dir}/user-home`);

// 1. A manager on a "VPS".
const vps = `${dir}/vps`;
let r = await namu(vps, ['setup', 'manager'], [
  '2', 'sk-ant-api03-test-key',      // Claude: API key (no ~/.claude login in this HOME)
  MONGO,
  URL_, '', 'vps1', '', 'A test VPS', '',   // gori URL, network, name, callers, description, catalog
  'n',                                // email tool
  '',                                 // trust the fingerprint shown
  'y',                                // save
  'n',                                // services
]);
assert.equal(r.code, 0, r.out);
assert.doesNotMatch(r.out, /sk-ant-api03-test-key/, 'the key must not be echoed');
const managerEnv = parseEnv(fs.readFileSync(`${vps}/namutgaji.env`, 'utf8'));
assert.equal(fs.statSync(`${vps}/namutgaji.env`).mode & 0o777, 0o600);
assert.equal(managerEnv.ANTHROPIC_API_KEY, 'sk-ant-api03-test-key');
assert.equal(managerEnv.NAMUTGAJI_MONGO_URI, MONGO);
assert.equal(managerEnv.NAMUTGAJI_GORI_URL, URL_);
assert.equal(managerEnv.NAMUTGAJI_GORI_SERVER_FINGERPRINT, server.fingerprint);
assert.equal(managerEnv.NAMUTGAJI_CHILD_PREFIX, 'vps1');
assert.equal(managerEnv.NAMUTGAJI_CALLERS, 'namu-telegram,namu-repl,namu-tasks');
assert.equal(managerEnv.NAMUTGAJI_GORI_CERT, 'certs/vps1.manager.pem');
assert.equal(fs.statSync(`${vps}/certs/vps1.manager-key.pem`).mode & 0o777, 0o600);
const managerFp = gori.fingerprintFromPem(fs.readFileSync(`${vps}/certs/vps1.manager.pem`));
assert.match(r.out, new RegExp(`gori register ${managerFp} --name vps1.manager --network namu`));
assert.match(r.out, /gori allow vps1\.manager from namu-telegram namu-repl namu-tasks/);
assert.match(r.out, /Or, if Namu is a gori admin, tell it in chat:\n  Register the gori agent vps1\.manager/);
ok('setup manager: writes namutgaji.env (mode 600), makes a certificate, pins the server, prints the registration');

// 2. Running it again keeps the certificate, and a wrong expected fingerprint is refused.
r = await namu(vps, ['setup', 'manager'], ['2', '', MONGO, '', '', '', '', '', '', 'n', '', 'y', 'n']);
assert.equal(r.code, 0, r.out);
assert.equal(gori.fingerprintFromPem(fs.readFileSync(`${vps}/certs/vps1.manager.pem`)), managerFp);
assert.equal(parseEnv(fs.readFileSync(`${vps}/namutgaji.env`, 'utf8')).ANTHROPIC_API_KEY, 'sk-ant-api03-test-key');
assert.ok(fs.existsSync(`${vps}/namutgaji.env.bak`));
r = await namu(vps, ['setup', 'manager'], ['2', '', MONGO, '', '', '', '', '', '', 'n', 'ab'.repeat(32), 'y', 'n']);
assert.notEqual(r.code, 0);
assert.match(r.out, /isn't the one the server presents\. Nothing was saved/);
ok('setup again: keeps the certificate and secrets as defaults; refuses a fingerprint that doesn\'t match');

// 3. Namu on the "main machine", with email, viewer and gori.
const main = `${dir}/main`;
r = await namu(main, ['setup', 'agent'], [
  '1', 'sk-ant-oat01-test-token',
  MONGO,
  'n',                                // Telegram
  '',                                 // tasks: yes
  'y', 'smtp.example.com', '', 'me@example.com', `pa ss'w"rd`, 'me@example.com', '',
  'y', '', '',                        // viewer on 127.0.0.1:8444
  'y', URL_, '', '', '',              // gori: URL, network, name; then trust
  '',                                 // admins: yes
  'y', 'n',
]);
assert.equal(r.code, 0, r.out);
const agentEnv = parseEnv(fs.readFileSync(`${main}/.env`, 'utf8'));
assert.equal(agentEnv.CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-test-token');
assert.equal(agentEnv.AGENT_SMTP_PASS, `pa ss'w"rd`);
assert.equal(agentEnv.AGENT_SMTP_PORT, '465');
assert.equal(agentEnv.AGENT_EMAIL_FROM, undefined);
assert.equal(agentEnv.AGENT_VIEWER_HOST, '127.0.0.1');
assert.equal(agentEnv.AGENT_GORI_REPL_CERT, 'certs/namu-repl.pem');
assert.equal(agentEnv.AGENT_GORI_BACKGROUND_CERT, 'certs/namu-tasks.pem');
assert.equal(agentEnv.AGENT_GORI_TELEGRAM_CERT, undefined);
assert.match(r.out, /gori register \w{64} --name namu-repl --network namu --admin/);
assert.match(r.out, /gori register \w{64} --name namu-tasks --network namu\n/);
ok('setup agent: Claude token, email (a password with quotes survives), viewer, gori certificates per client; the task loop isn\'t an admin');

// 4. Keeping other settings, and dropping what was turned off.
fs.appendFileSync(`${main}/.env`, 'AGENT_MY_OWN=kept\n');
r = await namu(main, ['setup', 'agent'], ['1', '', MONGO, 'n', '', 'n', 'n', 'y', '', '', '', '', '', 'y', 'n']);
assert.equal(r.code, 0, r.out);
const again = parseEnv(fs.readFileSync(`${main}/.env`, 'utf8'));
assert.equal(again.AGENT_MY_OWN, 'kept');
assert.equal(again.AGENT_SMTP_HOST, undefined);
assert.equal(again.AGENT_VIEWER_PORT, undefined);
assert.equal(again.AGENT_GORI_REPL_CERT, 'certs/namu-repl.pem');
ok('setup again: keeps variables it doesn\'t manage, drops email and viewer when turned off');

// 5. doctor: everything fine except what needs the real world.
r = await namu(main, ['doctor']);
assert.match(r.out, /ok    MongoDB: replica set "rs0"/);
assert.match(r.out, /ok    gori: wss:\/\/localhost:18700 is reachable and presents the trusted certificate/);
assert.match(r.out, /Claude: a Claude subscription token/);
r = await namu(vps, ['doctor']);
assert.match(r.out, /ok    gori: .* presents the trusted certificate/);
assert.match(r.out, new RegExp(`Namutgaji manager: vps1\\.manager, ${managerFp}`));
ok('doctor: checks MongoDB and the gori server, and prints the registration commands again');

// 6. The manager setup made actually runs and connects once registered.
const registry = new gori.Registry(registryPath).load();
registry.add({ fingerprint: managerFp, name: 'vps1.manager', networks: ['namu'] });
registry.save();
goriServer.reloadRegistry?.();
const child = spawn(process.execPath, [BIN, '--home', vps, 'start', 'manager'], { env: { ...process.env, HOME: `${dir}/user-home` } });
let log = '';
child.stdout.on('data', (d) => (log += d));
child.stderr.on('data', (d) => (log += d));
for (let i = 0; i < 150 && !/connected to gori as vps1\.manager/.test(log); i++) await new Promise((resolve) => setTimeout(resolve, 100));
child.kill('SIGTERM');
if (child.exitCode === null && child.signalCode === null) await new Promise((resolve) => child.on('exit', resolve));
assert.match(log, /connected to gori as vps1\.manager in network namu/, log);
ok('namu start manager: runs from the home folder with its settings and connects to gori');

// 7. A Namutgaji the manager defined starts with it, as a child process.
const childName = 'vps1.helper';
const childPrefix = `${vps}/namutgaji-data/${childName}/${childName}`;
fs.mkdirSync(path.dirname(childPrefix), { recursive: true });
const childCert = gori.generateCert(childPrefix, { commonName: childName });
registry.load();
registry.add({ fingerprint: childCert.fingerprint, name: childName, networks: ['namu'] });
registry.save();
const managerTree = await TreeOfKnowledge({ uri: MONGO, dbName: 'namutgaji_vps1__manager', reservedTypes: [] });
await managerTree.as({ client: 'namutgaji', id: 'test' }).entities.create({
  type: 'namutgaji_definition',
  summary: 'A helper',
  content: { name: childName, description: 'A helper', instructions: '', tools: ['web'], fingerprint: childCert.fingerprint, enabled: true },
  source: 'test',
});
await managerTree.close();
const restarted = spawn(process.execPath, [BIN, '--home', vps, 'start', 'manager'], { env: { ...process.env, HOME: `${dir}/user-home` } });
let log2 = '';
restarted.stdout.on('data', (d) => (log2 += d));
restarted.stderr.on('data', (d) => (log2 += d));
for (let i = 0; i < 300 && !/Started vps1\.helper/.test(log2); i++) await new Promise((resolve) => setTimeout(resolve, 100));
restarted.kill('SIGTERM');
if (restarted.exitCode === null && restarted.signalCode === null) await new Promise((resolve) => restarted.on('exit', resolve));
assert.match(log2, /Started vps1\.helper: ready/, log2);
ok('the manager starts the Namutgajis it defined as child processes, and they connect');

await goriServer.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} passed`);
process.exit(0);
