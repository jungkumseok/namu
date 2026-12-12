import fs from 'node:fs';
import path from 'node:path';
import { BSON, MongoClient } from 'mongodb';
import { namuHome } from './home.js';
import { askPassphrase, readArchive, readHeader, setEnvValue } from './uproot-archive.js';

// Replant: restores a Namu from a file uproot.js made, into Namu's home folder and the
// MongoDB its env files name.
//
//   namu replant <file> [--force] [--mongo-uri <uri>] [--namutgaji-mongo-uri <uri>]
//
// It checks everything before it writes anything. Without --force it refuses to
// overwrite an existing file or folder, or to restore into a database that
// isn't empty; with --force it replaces them. --mongo-uri and
// --namutgaji-mongo-uri replace AGENT_MONGO_URI and NAMUTGAJI_MONGO_URI, in the
// restored env files too. A file or folder an env variable named by an absolute
// path, which won't exist here, is put under replanted/ in the home folder, and the
// variable is changed to point there.

// Run by `namu uproot`/`namu replant`, which set NAMU_HOME.
const NAMU_DIR = namuHome();
const BATCH = 1000;
const URI_FLAGS = { '.env': ['AGENT_MONGO_URI', '--mongo-uri'], 'namutgaji.env': ['NAMUTGAJI_MONGO_URI', '--namutgaji-mongo-uri'] };

const flags = {};
const positional = [];
for (const args = process.argv.slice(2); args.length > 0; ) {
  const arg = args.shift();
  if (arg === '--force') flags.force = true;
  else if (arg === '--mongo-uri' || arg === '--namutgaji-mongo-uri') flags[arg] = args.shift();
  else positional.push(arg);
}
const flag = (name) => flags[name];
const force = Boolean(flags.force);
const [file] = positional;
if (!file || positional.length > 1) {
  console.error('Usage: namu replant <file> [--force] [--mongo-uri <uri>] [--namutgaji-mongo-uri <uri>]');
  process.exit(1);
}

// MongoDB lists a text index's key as { _fts: 'text', _ftsx: 1 }, but creating
// one takes the fields themselves, which its weights name.
function indexKey(key, weights) {
  if (!('_fts' in key)) return key;
  const spec = {};
  for (const [field, kind] of Object.entries(key)) {
    if (field === '_fts') for (const text of Object.keys(weights ?? {})) spec[text] = 'text';
    else if (field !== '_ftsx') spec[field] = kind;
  }
  return spec;
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

let payload;
try {
  const { header } = readHeader(file);
  console.log(`Replanting a Namu uprooted at ${header.createdAt}, into ${NAMU_DIR}`);
  payload = readArchive(file, await askPassphrase('Passphrase: '));
} catch (err) {
  fail(err.message);
}

// Where everything goes, and the env files as they'll be written.
const envTexts = Object.fromEntries(payload.envFiles.map(({ name, text }) => [name, text]));
const writes = [];
const placed = (item, isDir) => {
  // A relative value works here as it did there; an absolute one may not exist here.
  if (!path.isAbsolute(item.value)) return item.value;
  const target = item.inside ? item.path : path.join('replanted', item.key, isDir ? '' : path.basename(item.path)).replace(/\/$/, '');
  envTexts[item.envFile] = setEnvValue(envTexts[item.envFile], item.key, target);
  return target;
};
for (const item of payload.files) writes.push({ kind: 'file', item, target: placed(item, false) });
for (const item of payload.dirs) writes.push({ kind: 'folder', item, target: placed(item, true) });
for (const [envFile, [key, flagName]] of Object.entries(URI_FLAGS)) {
  if (flag(flagName) && envTexts[envFile] !== undefined) envTexts[envFile] = setEnvValue(envTexts[envFile], key, flag(flagName));
}
const uriFor = (envFile, key) => {
  const value = envTexts[envFile]?.match(new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=\\s*(.*)$`, 'm'))?.[1]?.trim();
  return value?.replace(/^(["'])(.*)\1$/, '$2');
};

// Check before writing anything.
const conflicts = [];
for (const name of Object.keys(envTexts)) if (fs.existsSync(path.join(NAMU_DIR, name))) conflicts.push(`${name} exists`);
for (const { kind, target } of writes) if (fs.existsSync(path.resolve(NAMU_DIR, target))) conflicts.push(`${kind} ${target} exists`);

const clients = new Map();
const targets = [];
for (const db of payload.databases) {
  const uri = uriFor(db.envFile, db.uriVar);
  if (!uri) fail(`${db.uriVar} isn't set in the restored ${db.envFile}: give it with ${URI_FLAGS[db.envFile][1]}`);
  if (!clients.has(uri)) {
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000 });
    try {
      await client.connect();
      const hello = await client.db('admin').command({ hello: 1 });
      if (!hello.setName) fail(`${uri} isn't a MongoDB replica set, which Namu needs. "namu setup" can start one for you with Docker.`);
    } catch (err) {
      fail(`Can't reach MongoDB at ${uri} (${db.uriVar}): ${err.message}`);
    }
    clients.set(uri, client);
  }
  const client = clients.get(uri);
  const existing = await client.db(db.name).listCollections({}, { nameOnly: true }).toArray();
  if (existing.length > 0) conflicts.push(`database ${db.name} isn't empty`);
  targets.push({ db, client });
}

if (conflicts.length > 0 && !force) {
  for (const client of clients.values()) await client.close();
  fail(`Nothing was changed, because this would overwrite:\n  ${conflicts.join('\n  ')}\nRun again with --force to replace them.`);
}

// Write the files.
for (const [name, text] of Object.entries(envTexts)) fs.writeFileSync(path.join(NAMU_DIR, name), text, { mode: 0o600 });
for (const name of Object.keys(envTexts)) fs.chmodSync(path.join(NAMU_DIR, name), 0o600);
for (const { kind, item, target } of writes) {
  const absolute = path.resolve(NAMU_DIR, target);
  if (kind === 'file') {
    fs.mkdirSync(path.dirname(absolute), { recursive: true, mode: 0o700 });
    fs.writeFileSync(absolute, Buffer.from(item.content, 'base64'), { mode: item.mode });
    fs.chmodSync(absolute, item.mode);
  } else {
    fs.rmSync(absolute, { recursive: true, force: true });
    fs.mkdirSync(absolute, { recursive: true, mode: item.mode });
    fs.chmodSync(absolute, item.mode);
    for (const entry of item.files) {
      const full = path.join(absolute, entry.path);
      fs.mkdirSync(path.dirname(full), { recursive: true, mode: item.mode });
      fs.writeFileSync(full, Buffer.from(entry.content, 'base64'), { mode: entry.mode });
      fs.chmodSync(full, entry.mode);
    }
  }
}

// Restore the databases.
const restored = [];
for (const { db, client } of targets) {
  const target = client.db(db.name);
  if (force) await target.dropDatabase();
  for (const collection of db.collections) {
    const options = BSON.EJSON.parse(collection.options, { relaxed: false });
    await target.createCollection(collection.name, options);
    const documents = BSON.EJSON.parse(collection.documents, { relaxed: false });
    for (let i = 0; i < documents.length; i += BATCH) await target.collection(collection.name).insertMany(documents.slice(i, i + BATCH), { ordered: true });
    for (const { key, name, v, ns, ...rest } of BSON.EJSON.parse(collection.indexes, { relaxed: false })) {
      if (name === '_id_') continue;
      await target.collection(collection.name).createIndex(indexKey(key, rest.weights), { name, ...rest });
    }
    const count = await target.collection(collection.name).countDocuments();
    if (count !== collection.count) fail(`${db.name}.${collection.name} has ${count} documents, not ${collection.count}`);
  }
  restored.push(`${db.name} (${db.collections.map((c) => `${c.name} ${c.count}`).join(', ')})`);
}
for (const client of clients.values()) await client.close();

console.log(`\nReplanted ${payload.host}'s Namu (uprooted ${payload.createdAt}):`);
console.log(`  env files:  ${Object.keys(envTexts).join(', ')} (mode 600)`);
for (const { kind, item, target } of writes) console.log(`  ${kind}:${' '.repeat(10 - kind.length)}${target} (${item.key}${target !== item.value ? `, was ${item.value}` : ''})`);
for (const line of restored) console.log(`  database:   ${line}`);
for (const note of payload.notes) console.log(`  note:       ${note}`);
console.log(`
Next:
  - Make sure the old Namu is stopped: two copies would fight over the Telegram bot and their gori connections.
  - Run "namu doctor" to check the settings on this machine, then start Namu as before, or install its
    services with "namu service install". Its gori certificates came along, so its registrations still hold.`);
