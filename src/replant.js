import fs from 'node:fs';
import path from 'node:path';
import { MongoClient } from 'mongodb';
import { namuHome } from './home.js';
import { NAMUTGAJI_FORMAT, askPassphrase, readArchive, readHeader, setEnvValue } from './uproot-archive.js';
import { databaseInUse, restoreDatabase } from './uproot-db.js';

// Replant: restores a Namu from a file uproot.js made, into Namu's home folder and the
// MongoDB its env files name.
//
//   namu replant <file> [--force] [--mongo-uri <uri>] [--namutgaji-mongo-uri <uri>]
//   namu replant <file> [--name <name> | --keep-name] [--force]   one Namutgaji, into this
//                                                       manager: see namutgaji-move.js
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
const URI_FLAGS = { '.env': ['AGENT_MONGO_URI', '--mongo-uri'], 'namutgaji.env': ['NAMUTGAJI_MONGO_URI', '--namutgaji-mongo-uri'] };

const flags = {};
const positional = [];
for (const args = process.argv.slice(2); args.length > 0; ) {
  const arg = args.shift();
  if (arg === '--force') flags.force = true;
  else if (arg === '--mongo-uri' || arg === '--namutgaji-mongo-uri' || arg === '--name') flags[arg] = args.shift();
  else if (arg === '--keep-name') flags.keepName = true;
  else positional.push(arg);
}
const flag = (name) => flags[name];
const force = Boolean(flags.force);
const [file] = positional;
if (!file || positional.length > 1) {
  console.error('Usage: namu replant <file> [--force] [--mongo-uri <uri>] [--namutgaji-mongo-uri <uri>]\n       namu replant <file> [--name <name> | --keep-name] [--force]    for one Namutgaji');
  process.exit(1);
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

let payload;
try {
  const { header } = readHeader(file);
  const what = header.version === NAMUTGAJI_FORMAT ? 'one Namutgaji' : 'a Namu';
  console.log(`Replanting ${what} uprooted at ${header.createdAt}, into ${NAMU_DIR}`);
  payload = readArchive(file, await askPassphrase('Passphrase: '));
} catch (err) {
  fail(err.message);
}

if (payload.kind === 'namutgaji') {
  if (flag('--mongo-uri') || flag('--namutgaji-mongo-uri')) fail('A single Namutgaji goes into the MongoDB this manager already uses: leave out --mongo-uri and --namutgaji-mongo-uri.');
  const { replantNamutgaji } = await import('./namutgaji-move.js');
  try {
    await replantNamutgaji({ home: NAMU_DIR, payload, name: flag('--name'), keepName: Boolean(flags.keepName), force });
    process.exit(0);
  } catch (err) {
    fail(err.message);
  }
}
if (flag('--name') || flags.keepName) fail('--name and --keep-name are for a single Namutgaji, from "namu uproot --namutgaji"');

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
  if (await databaseInUse(client, db.name)) conflicts.push(`database ${db.name} isn't empty`);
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
  try {
    restored.push(await restoreDatabase(client, db, { replace: force }));
  } catch (err) {
    fail(err.message);
  }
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
