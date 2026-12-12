// The pieces of the namu command that need no servers.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { parseEnv } from 'node:util';
import { formatFingerprint, parseGoriUrl } from '../src/cli/checks.js';
import { renderEnv } from '../src/cli/envfile.js';
import { chatRequest, registerCommands } from '../src/cli/registration.js';
import { renderUnit } from '../src/cli/service.js';
import { readArchive, writeArchive } from '../src/uproot-archive.js';
import { loadEnvFile } from '../src/home.js';
import { tempDir } from './helpers.js';

const dir = tempDir('cli');

// Env files: every value reads back as written, other settings are kept.
const values = { A: 'plain', B: 'with space', C: `it's`, D: `say "hi"`, E: `both ' and "`, F: 'a#b', G: '' };
const text = renderEnv({ header: ['Test'], sections: [{ title: 'Some', vars: values }], extra: { MINE: 'kept', A: 'overridden' } });
const back = parseEnv(text);
for (const [key, value] of Object.entries(values)) assert.equal(back[key], value || undefined, key);
assert.equal(back.MINE, 'kept');
assert.throws(() => renderEnv({ header: [], sections: [{ title: 'x', vars: { X: `'"\`` } }] }), /every kind of quote/);

// The environment wins over the file, as with node --env-file.
fs.writeFileSync(`${dir}/.env`, 'NAMU_T1=file\nNAMU_T2=file\n');
const env = { NAMU_T1: 'environment' };
loadEnvFile(`${dir}/.env`, env);
assert.deepEqual(env, { NAMU_T1: 'environment', NAMU_T2: 'file' });
console.log('ok    env files: values with spaces, quotes and # survive; the environment wins');

assert.ok(parseGoriUrl('wss://gori.example.com:8443').url);
assert.match(parseGoriUrl('https://gori.example.com').problem, /wss:\/\//);
assert.equal(formatFingerprint('ab'.repeat(32)), Array(32).fill('AB').join(':'));
const fp = 'cd'.repeat(32);
assert.deepEqual(registerCommands({ name: 'namu-telegram', fingerprint: fp, network: 'namu', admin: true }), [`gori register ${fp} --name namu-telegram --network namu --admin`]);
assert.deepEqual(registerCommands({ name: 'pi.manager', fingerprint: fp, network: 'net', callers: ['namu-telegram', 'namu-tasks'] }), [
  `gori register ${fp} --name pi.manager --network net`,
  'gori allow pi.manager from namu-telegram namu-tasks',
  'gori allow pi.manager call --none',
  'gori allow pi.manager send --none',
  'gori allow pi.manager publish --none',
]);
assert.match(chatRequest({ name: 'pi.manager', fingerprint: fp, callers: ['namu-telegram'] }), /^Register the gori agent pi\.manager with fingerprint cd.* Only namu-telegram may reach it/);
console.log('ok    gori: URLs, fingerprints and registration commands');

// The systemd unit runs `namu start <name> --home <home>`, quoted, and systemd accepts it.
const unit = renderUnit('manager', '/home/some one/.namu');
assert.match(unit, /^ExecStart=".*node[^"]*" ".*\/bin\/namu\.js" "start" "manager" "--home" "\/home\/some one\/\.namu"$/m);
assert.match(unit, /^Restart=on-failure$/m);
if (!spawnSync('systemd-analyze', ['--version']).error) {
  fs.writeFileSync(`${dir}/namu-test.service`, unit);
  const verify = spawnSync('systemd-analyze', ['--user', 'verify', `${dir}/namu-test.service`], { encoding: 'utf8' });
  assert.doesNotMatch(verify.stderr, /namu-test\.service:\d+:/, verify.stderr);
}
console.log('ok    service: the systemd unit is well formed');

// The uproot archive: a round trip, and a wrong passphrase.
const payload = { version: 1, createdAt: new Date().toISOString(), envFiles: [{ name: '.env', text: 'A=1\n' }] };
writeArchive(`${dir}/a.uproot`, payload, 'a long enough passphrase');
assert.equal(fs.statSync(`${dir}/a.uproot`).mode & 0o777, 0o600);
assert.deepEqual(readArchive(`${dir}/a.uproot`, 'a long enough passphrase'), payload);
assert.throws(() => readArchive(`${dir}/a.uproot`, 'not the passphrase'));
console.log('ok    uproot archive: round trip, mode 600, wrong passphrase refused');

// The command itself.
const namu = (...args) => spawnSync(process.execPath, [new URL('../bin/namu.js', import.meta.url).pathname, '--home', `${dir}/home`, ...args], { encoding: 'utf8' });
assert.match(namu('help').stdout, /Usage: namu <command>/);
assert.equal(namu('--version').stdout.trim(), JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url))).version);
let r = namu('start', 'telegram');
assert.equal(r.status, 1);
assert.match(r.stderr, /Run "namu setup" first/);
r = namu('start', 'nonsense');
assert.match(r.stderr, /namu start needs one of: repl, telegram, tasks, viewer, manager/);
r = namu('doctor');
assert.equal(r.status, 1);
assert.match(r.stdout, /No settings here\. Run "namu setup"/);
console.log('ok    namu: help, version, and clear messages without settings');
