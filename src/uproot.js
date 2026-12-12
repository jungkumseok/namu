import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BSON, MongoClient } from 'mongodb';
import { namuHome } from './home.js';
import { DATA_DIRS, ENV_FILES, FILE_VAR, MIN_PASSPHRASE, askPassphrase, readEnvFile, walk, writeArchive } from './uproot-archive.js';

// Uproot: packs this Namu's state into one encrypted file, for replant.js to
// restore on another machine.
//
//   namu uproot [--out namu.uproot]
//
// It takes, from Namu's home folder (see home.js): .env and namutgaji.env; the certificate, key and
// CA files their *_CERT, *_KEY and *_CA variables name; the viewer's and the
// Namutgaji manager's data folders; and from MongoDB, Namu's "namu" database
// and every "namutgaji_*" database on the manager's server, each read as one
// consistent snapshot, so Namu can keep running. It doesn't take code: Namu's
// own, node_modules, or a NAMUTGAJI_CATALOG module.

// Run by `namu uproot`/`namu replant`, which set NAMU_HOME.
const NAMU_DIR = namuHome();
const NAMU_DB = 'namu';
const NAMUTGAJI_DB_PREFIX = 'namutgaji_';

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

const isInside = (absolute) => !path.relative(NAMU_DIR, absolute).startsWith('..') && !path.isAbsolute(path.relative(NAMU_DIR, absolute));
const where = (absolute) => (isInside(absolute) ? path.relative(NAMU_DIR, absolute) : absolute);
const modeOf = (file) => fs.statSync(file).mode & 0o777;

async function dumpDatabase(client, name) {
  const db = client.db(name);
  const infos = (await db.listCollections({}, { nameOnly: false }).toArray()).filter(
    (info) => info.type === 'collection' && !info.name.startsWith('system.'),
  );
  // One snapshot for the whole database, so its collections agree with each other.
  const session = client.startSession({ snapshot: true });
  try {
    const collections = [];
    for (const info of infos) {
      const collection = db.collection(info.name);
      const documents = await collection.find({}, { session }).toArray();
      collections.push({
        name: info.name,
        options: BSON.EJSON.stringify(info.options ?? {}, { relaxed: false }),
        indexes: BSON.EJSON.stringify(await collection.indexes(), { relaxed: false }),
        count: documents.length,
        documents: BSON.EJSON.stringify(documents, { relaxed: false }),
      });
    }
    return { name, collections };
  } finally {
    await session.endSession();
  }
}

async function dumpDatabases(envFile, uriVar, uri, pick) {
  const client = new MongoClient(uri);
  await client.connect();
  try {
    const hello = await client.db('admin').command({ hello: 1 });
    if (!hello.setName) throw new Error(`${uriVar} in ${envFile} isn't a replica set, which Namu needs`);
    const names = (await client.db('admin').admin().listDatabases({ nameOnly: true })).databases.map((d) => d.name).filter(pick);
    const databases = [];
    for (const name of names) databases.push({ envFile, uriVar, ...(await dumpDatabase(client, name)) });
    return databases;
  } finally {
    await client.close();
  }
}

const out = path.resolve(argValue('--out') ?? `namu-${os.hostname()}-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}.uproot`);
if (fs.existsSync(out)) {
  console.error(`${out} already exists`);
  process.exit(1);
}

const payload = { version: 1, createdAt: new Date().toISOString(), host: os.hostname(), from: NAMU_DIR, envFiles: [], files: [], dirs: [], databases: [], notes: [] };

for (const envFile of ENV_FILES) {
  const full = path.join(NAMU_DIR, envFile);
  if (!fs.existsSync(full)) continue;
  payload.envFiles.push({ name: envFile, text: fs.readFileSync(full, 'utf8') });
  const env = readEnvFile(full);

  for (const [key, value] of Object.entries(env)) {
    if (!FILE_VAR.test(key) || !value) continue;
    const absolute = path.resolve(NAMU_DIR, value);
    // A *_KEY that isn't a file, such as an API key, isn't ours to take.
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) continue;
    payload.files.push({ envFile, key, value, inside: isInside(absolute), path: where(absolute), mode: modeOf(absolute), content: fs.readFileSync(absolute).toString('base64') });
  }

  for (const [key, fallback] of Object.entries(DATA_DIRS)) {
    if (key === 'NAMUTGAJI_MANAGER_DATA' && envFile !== 'namutgaji.env') continue;
    if (key === 'AGENT_VIEWER_DATA' && envFile !== '.env') continue;
    const value = env[key] || fallback;
    const absolute = path.resolve(NAMU_DIR, value);
    if (!fs.existsSync(absolute)) continue;
    payload.dirs.push({
      envFile, key, value, inside: isInside(absolute), path: where(absolute), mode: modeOf(absolute),
      files: walk(absolute).map(([relative, file]) => ({ path: relative, mode: modeOf(file), content: fs.readFileSync(file).toString('base64') })),
    });
  }

  if (envFile === '.env' && env.AGENT_MONGO_URI) {
    payload.databases.push(...(await dumpDatabases(envFile, 'AGENT_MONGO_URI', env.AGENT_MONGO_URI, (name) => name === NAMU_DB)));
  }
  if (envFile === 'namutgaji.env' && env.NAMUTGAJI_MONGO_URI) {
    const own = env.NAMUTGAJI_MONGO_DB;
    payload.databases.push(...(await dumpDatabases(envFile, 'NAMUTGAJI_MONGO_URI', env.NAMUTGAJI_MONGO_URI, (name) => name.startsWith(NAMUTGAJI_DB_PREFIX) || name === own)));
  }
  if (env.NAMUTGAJI_CATALOG) {
    payload.notes.push(`NAMUTGAJI_CATALOG in ${envFile} names ${env.NAMUTGAJI_CATALOG}. That's code, so it isn't included: copy it to the new machine yourself.`);
  }
}

if (payload.envFiles.length === 0) {
  console.error(`No .env or namutgaji.env in ${NAMU_DIR}: nothing to uproot`);
  process.exit(1);
}

const passphrase = await askPassphrase('Passphrase to encrypt it with: ');
if (passphrase.length < MIN_PASSPHRASE) {
  console.error(`Use a passphrase of at least ${MIN_PASSPHRASE} characters: the file holds your tokens, passwords and keys.`);
  process.exit(1);
}
if (!process.env.NAMU_UPROOT_PASSPHRASE && (await askPassphrase('Again: ')) !== passphrase) {
  console.error('The passphrases differ');
  process.exit(1);
}
writeArchive(out, payload, passphrase);

console.log(`\nUprooted ${NAMU_DIR} to ${out} (${(fs.statSync(out).size / 1024).toFixed(0)} KB, encrypted):`);
console.log(`  env files:  ${payload.envFiles.map((e) => e.name).join(', ')}`);
for (const f of payload.files) console.log(`  file:       ${f.path} (${f.key})`);
for (const d of payload.dirs) console.log(`  folder:     ${d.path} (${d.key}, ${d.files.length} files)`);
for (const db of payload.databases) console.log(`  database:   ${db.name} (${db.collections.map((c) => `${c.name} ${c.count}`).join(', ')})`);
for (const note of payload.notes) console.log(`  note:       ${note}`);
console.log('\nNamu here is still running. Stop it before you start the replanted one: two copies would fight over the Telegram bot and their gori connections.');
