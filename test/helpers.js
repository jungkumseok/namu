import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { MongoClient } from 'mongodb';

// Shared by the tests. None of them talk to a model.

// A fresh temporary folder, removed when the process exits.
export function tempDir(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `namu-test-${name}-`));
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A throwaway single-node MongoDB replica set of the test's own, so tests never
// touch a real database. Without mongod on the PATH, the test is skipped.
export async function throwawayMongo() {
  if (spawnSync('mongod', ['--version']).error) {
    console.log('# SKIP: needs mongod on the PATH, for a throwaway MongoDB');
    process.exit(0);
  }
  const dbpath = fs.mkdtempSync(path.join(os.tmpdir(), 'namu-test-mongo-'));
  const port = await freePort();
  const mongod = spawn('mongod', ['--dbpath', dbpath, '--port', String(port), '--bind_ip', '127.0.0.1', '--replSet', 'rs0', '--quiet', '--logpath', path.join(dbpath, 'mongod.log')], { stdio: 'ignore' });
  process.on('exit', () => {
    mongod.kill('SIGKILL');
    fs.rmSync(dbpath, { recursive: true, force: true });
  });
  let direct;
  for (let i = 0; ; i++) {
    direct = new MongoClient(`mongodb://127.0.0.1:${port}/?directConnection=true`, { serverSelectionTimeoutMS: 500 });
    try {
      await direct.db('admin').command({ ping: 1 });
      break;
    } catch (err) {
      await direct.close().catch(() => {});
      if (i > 100) throw new Error(`mongod didn't start: ${err.message}`);
      await sleep(200);
    }
  }
  await direct.db('admin').command({ replSetInitiate: { _id: 'rs0', members: [{ _id: 0, host: `127.0.0.1:${port}` }] } });
  for (let i = 0; !(await direct.db('admin').command({ hello: 1 })).isWritablePrimary; i++) {
    if (i > 100) throw new Error("mongod didn't become primary");
    await sleep(200);
  }
  await direct.close();
  return `mongodb://127.0.0.1:${port}/?replicaSet=rs0`;
}
