import fs from 'node:fs';
import path from 'node:path';
import { AGENT_ENV, MANAGER_ENV, readEnvFile } from '../home.js';
import { checkMongo, claudeAuth, fetchServerFingerprint, formatFingerprint, pingClaude, telegramBot } from './checks.js';
import { identities, registerCommands } from './registration.js';
import { serviceStates, systemdAvailable } from './service.js';

// `namu doctor`: checks this home's settings and what they point at, and says
// what to fix. Returns the number of problems.

const MIN_NODE = [22, 12];
// A URI without its password.
const redact = (uri) => uri.replace(/\/\/([^:@/]+):[^@/]*@/, '//$1:***@');

export async function doctor({ home, claude = false, log = console.log }) {
  let problems = 0;
  const ok = (text) => log(`  ok    ${text}`);
  const bad = (text) => {
    problems++;
    log(`  FIX   ${text}`);
  };
  const info = (text) => log(`        ${text}`);

  log(`Namu home: ${home}`);
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1])) ok(`Node ${process.versions.node}`);
  else bad(`Node ${process.versions.node}: Namu needs ${MIN_NODE.join('.')} or newer`);

  const files = [AGENT_ENV, MANAGER_ENV].filter((name) => fs.existsSync(path.join(home, name)));
  if (files.length === 0) {
    bad(`No settings here. Run "namu setup".`);
    return problems;
  }

  let gori = null;
  try {
    gori = (await import('gori-server')).default;
  } catch {
    // Only a problem if something uses gori; said below.
  }

  for (const name of files) {
    const file = path.join(home, name);
    const env = readEnvFile(file);
    const role = name === AGENT_ENV ? 'agent' : 'manager';
    log(`\n${role === 'agent' ? 'Namu' : 'Namutgaji manager'} (${file})`);
    const mode = fs.statSync(file).mode & 0o777;
    if (mode & 0o077) bad(`${name} can be read by others (mode ${mode.toString(8)}). It holds secrets: chmod 600 ${file}`);

    const auth = claudeAuth(env);
    if (!auth) bad('No way to sign in to Claude: run "namu setup" and give a token or an API key');
    else if (claude) {
      try {
        await pingClaude(env);
        ok(`Claude: signed in with ${auth}, and it answered`);
      } catch (err) {
        bad(`Claude, with ${auth}: ${err.message}`);
      }
    } else ok(`Claude: ${auth} ("namu doctor --claude" tries it, with one tiny request)`);

    const mongoVar = role === 'agent' ? 'AGENT_MONGO_URI' : 'NAMUTGAJI_MONGO_URI';
    if (!env[mongoVar]) bad(`${mongoVar} isn't set`);
    else {
      try {
        const { setName } = await checkMongo(env[mongoVar]);
        ok(`MongoDB: replica set "${setName}"`);
      } catch (err) {
        bad(`MongoDB at ${redact(env[mongoVar])}: ${err.message}`);
        if (err.steps) {
          info('To fix it, on the machine running MongoDB:');
          for (const step of err.steps) info(`  ${step}`);
        }
      }
    }

    if (role === 'agent') {
      if (env.AGENT_TELEGRAM_TOKEN) {
        try {
          const bot = await telegramBot(env.AGENT_TELEGRAM_TOKEN);
          const users = (env.AGENT_TELEGRAM_USERS ?? '').split(',').filter(Boolean).length;
          if (users === 0) bad(`Telegram: @${bot} has no allowed users (AGENT_TELEGRAM_USERS)`);
          else ok(`Telegram: @${bot}, ${users} allowed user${users === 1 ? '' : 's'}`);
        } catch (err) {
          bad(`Telegram: the token doesn't work: ${err.message}`);
        }
      } else info('Telegram: not set up');
      if (env.AGENT_VIEWER_PORT) ok(`Viewer: https://${env.AGENT_VIEWER_HOST || '127.0.0.1'}:${env.AGENT_VIEWER_PORT}`);
    } else {
      if (!env.NAMUTGAJI_CHILD_PREFIX) bad('NAMUTGAJI_CHILD_PREFIX isn\'t set');
      if (!env.NAMUTGAJI_CALLERS) bad('NAMUTGAJI_CALLERS isn\'t set, so no one can give it jobs');
      if (env.NAMUTGAJI_CATALOG && !fs.existsSync(path.resolve(home, env.NAMUTGAJI_CATALOG))) bad(`NAMUTGAJI_CATALOG: there's no ${path.resolve(home, env.NAMUTGAJI_CATALOG)}`);
    }
    if (env.AGENT_SMTP_HOST) ok(`Email: to ${env.AGENT_EMAIL_TO ?? '(AGENT_EMAIL_TO isn\'t set!)'} through ${env.AGENT_SMTP_HOST}`);
    else info('Email: not set up');

    const prefix = role === 'agent' ? 'AGENT_GORI_' : 'NAMUTGAJI_GORI_';
    const url = env[`${prefix}URL`];
    if (!url) {
      if (role === 'agent') info('gori: not set up, so Namu runs on its own');
      else bad('NAMUTGAJI_GORI_URL isn\'t set');
      continue;
    }
    if (!gori) {
      bad(`gori: ${prefix}URL is set, but the gori-server package isn't installed`);
      continue;
    }
    const mine = identities(home, gori).filter((identity) => identity.role === role);
    const missing = mine.filter((identity) => !identity.fingerprint);
    for (const identity of missing) bad(`gori: can't read the ${identity.label} certificate ${identity.certPath}`);
    const first = mine.find((identity) => identity.fingerprint);
    try {
      const keyVar = role === 'agent' ? `AGENT_GORI_${first?.client.toUpperCase()}_KEY` : 'NAMUTGAJI_GORI_KEY';
      const seen = await fetchServerFingerprint(url, first ? { cert: fs.readFileSync(first.certPath), key: fs.readFileSync(path.resolve(home, env[keyVar])) } : {});
      const expected = env[`${prefix}SERVER_FINGERPRINT`]?.replace(/:/g, '').toLowerCase();
      if (expected && seen !== expected) bad(`gori: ${url} presents a certificate with fingerprint ${formatFingerprint(seen)}, not the one in ${prefix}SERVER_FINGERPRINT`);
      else ok(`gori: ${url} is reachable${expected ? ' and presents the trusted certificate' : ''}`);
    } catch (err) {
      bad(`gori: ${err.message}`);
    }
    if (mine.length > 0) {
      info('Its gori identities, and how to register them on the gori server if you haven\'t:');
      for (const identity of mine.filter((item) => item.fingerprint)) {
        info(`  ${identity.label}: ${identity.name}, ${identity.fingerprint}`);
        for (const command of registerCommands(identity)) info(`    ${command}`);
      }
      if (role === 'agent') info('  Add --admin to the chat clients if Namu should manage gori from chat.');
      info('Whether gori accepts them shows in each service\'s log ("namu logs <name>"), as "connected to gori".');
    }
  }

  if (await systemdAvailable()) {
    const installed = (await serviceStates()).filter((s) => s.installed);
    log('\nServices');
    if (installed.length === 0) info('none installed ("namu service install")');
    for (const s of installed) {
      const elsewhere = s.home && path.resolve(s.home) !== home ? `, for ${s.home}` : '';
      if (s.state === 'active') ok(`${s.unit}: ${s.state}${elsewhere}`);
      else bad(`${s.unit}: ${s.state}${elsewhere}. See "namu logs ${s.name}"`);
    }
  }
  log(problems === 0 ? '\nNo problems found.' : `\n${problems} thing${problems === 1 ? '' : 's'} to fix.`);
  return problems;
}
