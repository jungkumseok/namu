// Moving one Namutgaji from the manager that made it ("pi", on one MongoDB) to
// other managers ("aws" and "gcp", on another), through the namu CLI: renamed
// by default, --name, --keep-name, and what it refuses. No model, no gori server.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import gori from 'gori-server';
import { MongoClient } from 'mongodb';
import { certPrefix, DEFINITION_TYPE, definitionTypes } from '../src/namutgaji-definitions.js';
import { defaultDbName } from '../src/namutgaji.js';
import { JOB_TYPES, TreeOfKnowledge } from '../src/tok.js';
import { tempDir, throwawayMongo } from './helpers.js';

const BIN = path.resolve('bin/namu.js');
const PASS = 'a long enough passphrase';
const [oldMongo, newMongo] = [await throwawayMongo(), await throwawayMongo()];
const dir = tempDir('namu-move-');

// A manager's home folder with this prefix, MongoDB and optional catalog.
function managerHome(prefix, mongo, extra = '') {
  const home = path.join(dir, prefix);
  fs.mkdirSync(home);
  fs.writeFileSync(
    path.join(home, 'namutgaji.env'),
    `NAMUTGAJI_CHILD_PREFIX=${prefix}\nNAMUTGAJI_MONGO_URI=${mongo}\nNAMUTGAJI_CALLERS=namu.telegram\nNAMUTGAJI_GORI_URL=wss://gori.example:10000\nNAMUTGAJI_GORI_NETWORK=namu\n${extra}`,
    { mode: 0o600 },
  );
  return home;
}

const namu = (...args) => {
  const res = spawnSync(process.execPath, [BIN, ...args], { env: { ...process.env, NAMU_UPROOT_PASSPHRASE: PASS }, encoding: 'utf8' });
  return { status: res.status, out: res.stdout + res.stderr };
};

// The old manager, with a custom catalog entry, and one Namutgaji it made that remembers something.
fs.writeFileSync(path.join(dir, 'catalog.js'), `export default ({ tool, z, textResult }) => ({ rhymes: { description: 'Find rhymes.', tools: [tool('rhyme', 'Rhymes', { word: z.string() }, async () => textResult('moon'))] } });\n`);
const pi = managerHome('pi', oldMongo, `NAMUTGAJI_CATALOG=${path.join(dir, 'catalog.js')}\n`);
const poet = 'pi.haiku-poet';
const { fingerprint: oldFingerprint } = gori.generateCert(certPrefix(path.join(pi, 'namutgaji-data'), poet), { commonName: poet, days: 2 });
{
  const managerTree = await TreeOfKnowledge({ uri: oldMongo, dbName: defaultDbName('pi.manager'), reservedTypes: [...JOB_TYPES, ...definitionTypes(['web', 'email', 'rhymes'])] });
  await managerTree.as({ client: 'test', id: 'test' }).entities.create({
    type: DEFINITION_TYPE,
    summary: `Namutgaji ${poet}: Writes haiku`,
    content: { name: poet, description: 'Writes haiku', instructions: 'Five, seven, five.', tools: ['web', 'rhymes'], fingerprint: oldFingerprint, enabled: true },
    source: 'test',
  });
  await managerTree.close();
  const poetTree = await TreeOfKnowledge({ uri: oldMongo, dbName: defaultDbName(poet), reservedTypes: JOB_TYPES });
  await poetTree.as({ client: 'test', id: 'test' }).entities.create({ type: 'agent_memory', summary: 'The user likes autumn haiku', parent: 'root_memory', source: 'test' });
  await poetTree.close();
}

let passed = 0;
const ok = (name) => { passed++; console.log(`ok    ${name}`); };

// Uproot it, by its short name.
const archive = path.join(dir, 'poet.uproot');
let res = namu('uproot', '--home', pi, '--namutgaji', 'haiku-poet', '--out', archive);
assert.equal(res.status, 0, res.out);
assert.match(res.out, /Uprooted pi\.haiku-poet from pi\.manager/);
assert.match(res.out, /tools: {6}web, rhymes/);
assert.equal(fs.statSync(archive).mode & 0o777, 0o600);
res = namu('uproot', '--home', pi, '--namutgaji', 'nobody', '--out', path.join(dir, 'x.uproot'));
assert.equal(res.status, 1);
assert.match(res.out, /no Namutgaji "pi\.nobody"\. It has: pi\.haiku-poet/);
ok('uproot --namutgaji packs one Namutgaji, by its short name; an unknown one lists what there is');

// A manager whose catalog lacks "rhymes" refuses it, and changes nothing.
const bare = managerHome('bare', newMongo);
res = namu('replant', archive, '--home', bare);
assert.equal(res.status, 1);
assert.match(res.out, /uses the catalog entries "rhymes", which this manager's catalog doesn't have/);
assert.ok(!fs.existsSync(path.join(bare, 'namutgaji-data')));
ok('replant refuses a Namutgaji whose tools the new catalog lacks, without changing anything');

// Default: the new manager's prefix, a new certificate, the memory, the registration commands.
const catalogLine = `NAMUTGAJI_CATALOG=${path.join(dir, 'catalog.js')}\n`;
const aws = managerHome('aws', newMongo, catalogLine);
res = namu('replant', archive, '--home', aws);
assert.equal(res.status, 0, res.out);
assert.match(res.out, /into aws\.manager, as aws\.haiku-poet/);
const client = new MongoClient(newMongo);
await client.connect();
const definitionOf = (manager, name) => client.db(defaultDbName(manager)).collection('entities').findOne({ type: DEFINITION_TYPE, 'content.name': name });
const moved = await definitionOf('aws.manager', 'aws.haiku-poet');
assert.equal(moved.content.description, 'Writes haiku');
assert.deepEqual(moved.content.tools, ['web', 'rhymes']);
assert.equal(moved.content.enabled, true);
assert.notEqual(moved.content.fingerprint, oldFingerprint);
const newCert = `${certPrefix(path.join(aws, 'namutgaji-data'), 'aws.haiku-poet')}.pem`;
assert.equal(gori.fingerprintFromPem(fs.readFileSync(newCert)), moved.content.fingerprint);
assert.equal(fs.statSync(newCert.replace(/\.pem$/, '-key.pem')).mode & 0o777, 0o600);
const memory = await client.db(defaultDbName('aws.haiku-poet')).collection('entities').findOne({ summary: 'The user likes autumn haiku' });
assert.ok(memory, 'its memory came along');
assert.match(res.out, new RegExp(`gori register ${moved.content.fingerprint} --name aws\\.haiku-poet --network namu`));
assert.match(res.out, /gori allow aws\.haiku-poet from namu\.telegram/);
assert.match(res.out, /gori allow aws\.haiku-poet call --none/);
assert.match(res.out, /gori unregister pi\.haiku-poet/);
assert.match(res.out, /Tell Namu that pi\.haiku-poet is now aws\.haiku-poet/);
ok('replant: renamed to the new prefix, with a new certificate, its definition, memory and the gori commands');

// Again: refused, since aws already has it.
res = namu('replant', archive, '--home', aws);
assert.equal(res.status, 1);
assert.match(res.out, /already has a Namutgaji "aws\.haiku-poet"\. Give another name with --name/);
// --name: another name on the same manager.
res = namu('replant', archive, '--home', aws, '--name', 'poet-two');
assert.equal(res.status, 0, res.out);
assert.ok(await definitionOf('aws.manager', 'aws.poet-two'));
assert.ok(await client.db(defaultDbName('aws.poet-two')).collection('entities').findOne({ summary: 'The user likes autumn haiku' }));
res = namu('replant', archive, '--home', aws, '--name', 'Bad Name');
assert.equal(res.status, 1);
assert.match(res.out, /isn't a valid name/);
res = namu('replant', archive, '--home', aws, '--name', 'x', '--keep-name');
assert.match(res.out, /either --name or --keep-name/);
ok('replant: refuses a name the manager already has; --name renames; bad names and both options are refused');

// --keep-name: the same name and certificate, so the gori registration holds.
const gcp = managerHome('gcp', newMongo, catalogLine);
res = namu('replant', archive, '--home', gcp, '--keep-name');
assert.equal(res.status, 0, res.out);
const kept = await definitionOf('gcp.manager', poet);
assert.equal(kept.content.fingerprint, oldFingerprint);
assert.equal(gori.fingerprintFromPem(fs.readFileSync(`${certPrefix(path.join(gcp, 'namutgaji-data'), poet)}.pem`)), oldFingerprint);
assert.match(res.out, /kept its name and certificate, so its gori registration still holds/);
assert.doesNotMatch(res.out, /gori register/);
ok('replant --keep-name: same name, certificate and fingerprint, no registration needed');

// A database in the way is refused, and replaced with --force.
await client.db(defaultDbName('gcp.haiku-poet')).collection('leftover').insertOne({ x: 1 });
res = namu('replant', archive, '--home', gcp);
assert.equal(res.status, 1);
assert.match(res.out, /its database namutgaji_gcp__haiku_poet isn't empty/);
res = namu('replant', archive, '--home', gcp, '--force');
assert.equal(res.status, 0, res.out);
assert.deepEqual((await client.db(defaultDbName('gcp.haiku-poet')).listCollections().toArray()).map((c) => c.name).includes('leftover'), false);
ok('replant: a non-empty database is refused, and replaced with --force');

// A whole-Namu replant doesn't take the single-Namutgaji options.
res = namu('replant', archive, '--home', path.join(dir, 'nowhere'));
assert.equal(res.status, 1);
assert.match(res.out, /no namutgaji\.env/i);

await client.close();
console.log(`\n${passed} passed`);
process.exit(0);
