// What setup and doctor say about a MongoDB that isn't a ready replica set:
// standalone, configured but not initiated, or fine. Real mongod processes.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkMongo } from '../src/cli/checks.js';
import { freePort, throwawayMongo } from './helpers.js';

if (spawnSync('mongod', ['--version']).error) {
  console.log('# SKIP: needs mongod on the PATH');
  process.exit(0);
}

// A mongod with these extra arguments, until the test ends.
async function mongod(args = []) {
  const dbpath = fs.mkdtempSync(path.join(os.tmpdir(), 'namu-test-mongo-'));
  const port = await freePort();
  const child = spawn('mongod', ['--dbpath', dbpath, '--port', String(port), '--bind_ip', '127.0.0.1', '--quiet', '--logpath', path.join(dbpath, 'mongod.log'), ...args], { stdio: 'ignore' });
  process.on('exit', () => {
    child.kill('SIGKILL');
    fs.rmSync(dbpath, { recursive: true, force: true });
  });
  // Wait until it answers.
  for (let i = 0; ; i++) {
    try {
      await checkMongo(`mongodb://127.0.0.1:${port}/?directConnection=true`, 500);
      break;
    } catch (err) {
      if (!/ECONNREFUSED|timed out/i.test(err.message) || i > 60) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  return port;
}

let passed = 0;
const ok = (name) => { passed++; console.log(`ok    ${name}`); };

// Standalone, with the URI setup suggests: the driver alone would only time out.
const standalone = await mongod();
let err = await checkMongo(`mongodb://127.0.0.1:${standalone}/?replicaSet=rs0`, 1500).catch((e) => e);
assert.match(err.message, /standalone/);
assert.ok(err.steps.some((line) => line.includes('replSetName: rs0')));
assert.ok(err.steps.some((line) => line.includes('systemctl restart mongod')));
assert.ok(err.steps.some((line) => line.includes(`host: "127.0.0.1:${standalone}"`)));
err = await checkMongo(`mongodb://127.0.0.1:${standalone}/`, 1500).catch((e) => e);
assert.match(err.message, /standalone/, 'also without replicaSet in the URI');
ok('standalone: says so, and gives the mongod.conf, restart and rs.initiate steps with its address');

// Configured as a replica set, but never initiated.
const uninitiated = await mongod(['--replSet', 'rs0']);
err = await checkMongo(`mongodb://127.0.0.1:${uninitiated}/?replicaSet=rs0`, 1500).catch((e) => e);
assert.match(err.message, /hasn't been started \(initiated\)/);
assert.ok(!err.steps.some((line) => line.includes('replSetName')), 'no config change needed');
assert.ok(err.steps.some((line) => line === `  mongosh --quiet --port ${uninitiated} --eval 'rs.initiate({ _id: "rs0", members: [{ _id: 0, host: "127.0.0.1:${uninitiated}" }] })'`));
ok('configured but not initiated: only the rs.initiate step');

// A ready replica set, and one asked for by the wrong name.
const ready = await throwawayMongo();
assert.deepEqual(await checkMongo(ready), { setName: 'rs0' });
err = await checkMongo(ready.replace('replicaSet=rs0', 'replicaSet=other'), 1500).catch((e) => e);
assert.match(err.message, /named "rs0", but the URI asks for "other"/);
ok('a ready replica set passes; a wrong replicaSet name is pointed out');

// Nothing there: the driver's own error, no steps.
err = await checkMongo(`mongodb://127.0.0.1:${await freePort()}/?replicaSet=rs0`, 500).catch((e) => e);
assert.equal(err.steps, undefined);
ok('unreachable: the plain error, no steps');

console.log(`\n${passed} passed`);
process.exit(0);
