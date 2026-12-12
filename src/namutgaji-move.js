import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import gori from 'gori-server';
import { MongoClient } from 'mongodb';
import { checkMongo, hasCommand } from './cli/checks.js';
import { chatRequest, registerCommands } from './cli/registration.js';
import { MANAGER_ENV, readEnvFile } from './home.js';
import { loadCatalog } from './namutgaji-catalog.js';
import {
  CERT_DAYS,
  CHILD_NAME_PATTERN,
  certPrefix,
  DEFINITION_TYPE,
  definitionTypes,
  fullName,
  MAX_CHILD_NAME,
  MAX_PREFIX,
  managerSettings,
  validPrefix,
} from './namutgaji-definitions.js';
import { defaultDbName } from './namutgaji.js';
import { JOB_TYPES, TreeOfKnowledge } from './tok.js';
import { askNewPassphrase, writeArchive } from './uproot-archive.js';
import { databaseInUse, dumpDatabase, restoreDatabase } from './uproot-db.js';

// Moving one Namutgaji from the manager that made it to another manager:
//
//   namu uproot --namutgaji <name> [--out <file>]     on the old manager's machine
//   namu replant <file> [--name <name> | --keep-name] [--force]   on the new one's
//
// The archive holds its definition, certificate and key, and its own database.
// Replanting gives it the new manager's prefix ("pi.haiku-poet" becomes
// "aws.haiku-poet"), with a new certificate to register on gori, since gori names
// are tied to certificates. --name picks another name, and --keep-name keeps the
// old one, and with it the certificate and gori registration. Neither side's
// settings change, and the old manager keeps it until you remove it there.

const fail = (message) => {
  throw Object.assign(new Error(message), { code: 'MOVE_FAILED' });
};

function managerHome(home) {
  const file = path.join(home, MANAGER_ENV);
  if (!fs.existsSync(file)) fail(`There's no ${MANAGER_ENV} in ${home}, so this isn't a Namutgaji manager's home folder. Run "namu setup manager" first, or give --home.`);
  const env = readEnvFile(file);
  const settings = managerSettings(env, home);
  if (!validPrefix(settings.prefix)) fail(`NAMUTGAJI_CHILD_PREFIX in ${file} isn't set to a valid prefix`);
  if (!env.NAMUTGAJI_MONGO_URI) fail(`NAMUTGAJI_MONGO_URI isn't set in ${file}`);
  return { env, settings };
}

async function connect(uri) {
  try {
    await checkMongo(uri);
  } catch (err) {
    fail(`Can't use MongoDB (NAMUTGAJI_MONGO_URI): ${err.message}${err.steps ? `\n  ${err.steps.join('\n  ')}` : ''}`);
  }
  const client = new MongoClient(uri);
  await client.connect();
  return client;
}

const findDefinition = (client, dbName, name) =>
  client.db(dbName).collection('entities').findOne({ type: DEFINITION_TYPE, 'content.name': name });

// Packs the Namutgaji `given` ("haiku-poet" or "pi.haiku-poet") of the manager
// in `home` into `out`. Returns what it packed.
export async function uprootNamutgaji({ home, name: given, out }) {
  const { env, settings } = managerHome(home);
  const name = fullName(settings.prefix, given);
  const client = await connect(env.NAMUTGAJI_MONGO_URI);
  let payload;
  try {
    const definition = await findDefinition(client, settings.dbName, name);
    if (!definition) {
      const all = await client.db(settings.dbName).collection('entities').find({ type: DEFINITION_TYPE }).toArray();
      fail(`${settings.name} has no Namutgaji "${name}". It has: ${all.map((d) => d.content.name).join(', ') || 'none'}`);
    }
    const files = certPrefix(settings.dataDir, name);
    const [cert, key] = [`${files}.pem`, `${files}-key.pem`];
    for (const file of [cert, key]) if (!fs.existsSync(file)) fail(`${name}'s certificate or key is missing: ${file}`);
    payload = {
      version: 1,
      kind: 'namutgaji',
      createdAt: new Date().toISOString(),
      host: os.hostname(),
      manager: settings.name,
      namutgaji: {
        name,
        content: definition.content,
        cert: fs.readFileSync(cert).toString('base64'),
        key: fs.readFileSync(key).toString('base64'),
      },
      database: await dumpDatabase(client, defaultDbName(name)),
    };
  } finally {
    await client.close();
  }

  const file = path.resolve(out ?? `${payload.namutgaji.name}-${payload.createdAt.slice(0, 16).replace(/[-:T]/g, '')}.uproot`);
  if (fs.existsSync(file)) fail(`${file} already exists`);
  writeArchive(file, payload, await askNewPassphrase());

  const { content, name: moved } = payload.namutgaji;
  const { database } = payload;
  console.log(`\nUprooted ${moved} from ${settings.name} to ${file} (${(fs.statSync(file).size / 1024).toFixed(0)} KB, encrypted):`);
  console.log(`  definition: ${content.description.length > 70 ? `${content.description.slice(0, 67)}...` : content.description}`);
  console.log(`  tools:      ${content.tools.join(', ') || 'none'} (the new manager's catalog needs these)`);
  console.log(`  certificate and key`);
  console.log(`  database:   ${database.name} (${database.collections.map((c) => `${c.name} ${c.count}`).join(', ') || 'empty'})`);
  console.log(`
It's still defined${content.enabled ? ' and running' : ''} here. On the new manager's machine, run "namu replant ${path.basename(file)}".
Once it runs there, remove it here: ask Namu to have ${settings.name} remove ${moved}. That deletes its
definition and certificate here; its database ${database.name} stays on this MongoDB until you drop it.`);
  return payload;
}

// The full name to replant as: the new prefix with the old short name, unless
// `name` or `keepName` says otherwise.
function newNameFor(old, prefix, { name, keepName }) {
  if (name && keepName) fail('Give either --name or --keep-name, not both');
  const full = keepName ? old : name ? fullName(prefix, name) : `${prefix}.${old.slice(old.indexOf('.') + 1)}`;
  const dot = full.indexOf('.');
  const [first, rest] = [full.slice(0, dot), full.slice(dot + 1)];
  if (dot < 1 || !CHILD_NAME_PATTERN.test(first) || first.length > MAX_PREFIX || !CHILD_NAME_PATTERN.test(rest) || rest.length > MAX_CHILD_NAME) {
    fail(`"${full}" isn't a valid name: a prefix of up to ${MAX_PREFIX} and a name of up to ${MAX_CHILD_NAME} lowercase letters, digits and single hyphens, like "${prefix}.haiku-poet"`);
  }
  return full;
}

// Adds the Namutgaji in `payload` to the manager in `home`. Checks everything
// it can before it writes anything. Returns { name, fingerprint, renamed }.
export async function replantNamutgaji({ home, payload, name: given, keepName = false, force = false }) {
  const { env, settings } = managerHome(home);
  const { name: old, content } = payload.namutgaji;
  const name = newNameFor(old, settings.prefix, { name: given, keepName });
  const renamed = name !== old;
  if (name === settings.name) fail(`${name} is this manager's own name`);

  let catalog;
  try {
    catalog = await loadCatalog({ ...env, NAMUTGAJI_CATALOG: env.NAMUTGAJI_CATALOG ? path.resolve(home, env.NAMUTGAJI_CATALOG) : '' });
  } catch (err) {
    fail(`This manager's tool catalog doesn't load: ${err.message}`);
  }
  const missing = content.tools.filter((t) => !catalog.names.includes(t));
  if (missing.length > 0) {
    fail(`${old} uses the catalog entries ${missing.map((t) => `"${t}"`).join(', ')}, which this manager's catalog doesn't have. Add them to NAMUTGAJI_CATALOG here (${env.NAMUTGAJI_CATALOG || 'not set'}), then replant again.`);
  }
  if (renamed && !(await hasCommand('openssl', ['version']))) fail(`Renaming it makes a new certificate, which needs openssl. Install it, or use --keep-name.`);

  const files = certPrefix(settings.dataDir, name);
  const dbName = defaultDbName(name);
  const client = await connect(env.NAMUTGAJI_MONGO_URI);
  try {
    if (await findDefinition(client, settings.dbName, name)) {
      fail(`${settings.name} already has a Namutgaji "${name}". Give another name with --name.`);
    }
    const conflicts = [];
    if (fs.existsSync(path.dirname(files))) conflicts.push(`its certificate folder ${path.dirname(files)} exists`);
    if (await databaseInUse(client, dbName)) conflicts.push(`its database ${dbName} isn't empty`);
    if (conflicts.length > 0 && !force) {
      fail(`Nothing was changed, because ${conflicts.join(', and ')}. Run again with --force to replace them, or give another name with --name.`);
    }

    // The certificate: the same one under the same name, or a new one, since gori
    // ties a name to a certificate.
    fs.rmSync(path.dirname(files), { recursive: true, force: true });
    fs.mkdirSync(path.dirname(files), { recursive: true, mode: 0o700 });
    let fingerprint;
    if (renamed) {
      ({ fingerprint } = gori.generateCert(files, { commonName: name, days: CERT_DAYS }));
    } else {
      fs.writeFileSync(`${files}.pem`, Buffer.from(payload.namutgaji.cert, 'base64'), { mode: 0o644 });
      fs.writeFileSync(`${files}-key.pem`, Buffer.from(payload.namutgaji.key, 'base64'), { mode: 0o600 });
      fingerprint = gori.fingerprintFromPem(fs.readFileSync(`${files}.pem`));
    }

    const restored = await restoreDatabase(client, payload.database, { name: dbName, replace: force });

    const tree = await TreeOfKnowledge({ uri: env.NAMUTGAJI_MONGO_URI, dbName: settings.dbName, reservedTypes: [...JOB_TYPES, ...definitionTypes(catalog.names)] });
    try {
      await tree.as({ client: 'namu-replant', id: os.hostname() }).entities.create({
        type: DEFINITION_TYPE,
        summary: `Namutgaji ${name}: ${content.description}`.slice(0, 200),
        content: { ...content, name, fingerprint },
        source: `Moved from ${payload.manager} on ${payload.host}${renamed ? `, where it was ${old}` : ''}`,
      });
    } finally {
      await tree.close();
    }

    report({ settings, env, payload, name, old, renamed, fingerprint, files, restored });
    return { name, fingerprint, renamed };
  } finally {
    await client.close();
  }
}

function report({ settings, env, payload, name, old, renamed, fingerprint, files, restored }) {
  const { content } = payload.namutgaji;
  console.log(`\nReplanted ${old} from ${payload.manager} (${payload.host}) into ${settings.name}${renamed ? `, as ${name}` : ''}:`);
  console.log(`  definition: ${name}, tools: ${content.tools.join(', ') || 'none'}`);
  console.log(`  certificate: ${files}.pem${renamed ? ' (new)' : ' (the same one)'}`);
  console.log(`  database:   ${restored}`);
  console.log('\nNext:');
  if (renamed) {
    const registration = { name, fingerprint, network: env.NAMUTGAJI_GORI_NETWORK ?? 'namu', callers: settings.callers };
    console.log(`  - Its name changed, so it has a new certificate. Register it where gori's registry is:`);
    for (const command of registerCommands(registration)) console.log(`      ${command}`);
    console.log(`    Or, if Namu is a gori admin, tell it in chat:\n      ${chatRequest(registration)}`);
    console.log(`  - Remove ${old} from ${payload.manager} (ask Namu to have ${payload.manager} remove it), then unregister its old name:`);
    console.log(`      gori unregister ${old}`);
    console.log(`  - Tell Namu that ${old} is now ${name}, so its notes and scheduled tasks use the new name.`);
  } else {
    console.log(`  - It kept its name and certificate, so its gori registration still holds.`);
    console.log(`  - Stop it on ${payload.manager} before starting it here (ask Namu to have ${payload.manager} remove ${old}):`);
    console.log(`    with one certificate, each copy's connection to gori pushes the other's off.`);
  }
  if (content.enabled) {
    console.log(`  - It was running, so it starts when ${settings.name} next starts: restart it with`);
    console.log(`      systemctl --user restart namu-manager`);
    console.log(`    or ask Namu to have ${settings.name} spawn ${name}.`);
  } else {
    console.log(`  - It wasn't running. To start it, ask Namu to have ${settings.name} spawn ${name}.`);
  }
}
