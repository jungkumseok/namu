import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENT_ENV, MANAGER_ENV, readEnvFile } from '../home.js';
import {
  checkMongo,
  claudeLoginExists,
  DEFAULT_MONGO_URI,
  dockerMongoCommands,
  fetchServerFingerprint,
  formatFingerprint,
  hasCommand,
  parseGoriUrl,
  startDockerMongo,
  telegramBot,
  waitForTelegramUser,
} from './checks.js';
import { renderEnv, writeEnvFile } from './envfile.js';
import { chatRequest, registerCommands } from './registration.js';
import { configuredServices, installServices, systemdAvailable, unitName } from './service.js';

// `namu setup`: asks for what this machine's Namu needs and writes it to the
// home folder's env files. Run it again to change something: the current values
// are the defaults, and gori certificates are kept, so registrations still hold.
//
// Two roles, each with its own env file, so one machine can have both:
//   agent    Namu itself: Telegram and the terminal, scheduled tasks, the viewer  (.env)
//   manager  a Namutgaji manager, which runs worker agents for a Namu elsewhere  (namutgaji.env)

const NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_PREFIX = 15;
const CERT_DAYS = 3650;
const CERT_DIR = 'certs';

async function loadGori() {
  try {
    return (await import('gori-server')).default;
  } catch {
    throw new Error('Connecting to gori needs the gori-server package, which should have been installed with Namu. Install it with "npm install -g gori-server" (or next to Namu), then run setup again.');
  }
}

// A name for this host that fits a manager prefix: "My-VPS.example" -> "my-vps".
function hostPrefix() {
  const name = os.hostname().split('.')[0].toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return (name || 'host').slice(0, MAX_PREFIX).replace(/-+$/, '');
}

const checkName = (max) => (value) =>
  NAME_PATTERN.test(value) && value.length <= max ? null : `Use up to ${max} lowercase letters, digits and single hyphens.`;

// The certificate and key for the gori identity `name`: the existing ones if
// the settings already name them, so its registration still holds.
async function ensureCert(home, gori, name, current) {
  if (current?.cert && current?.key && fs.existsSync(path.resolve(home, current.cert)) && fs.existsSync(path.resolve(home, current.key))) {
    return { cert: current.cert, key: current.key, fingerprint: gori.fingerprintFromPem(fs.readFileSync(path.resolve(home, current.cert))), made: false };
  }
  const prefix = path.join(CERT_DIR, name);
  fs.mkdirSync(path.join(home, CERT_DIR), { recursive: true, mode: 0o700 });
  if (!(await hasCommand('openssl', ['version']))) throw new Error('Making a gori certificate needs openssl. Install it, then run setup again.');
  const { certPath, keyPath, fingerprint } = gori.generateCert(path.join(home, prefix), { commonName: name, days: CERT_DAYS });
  return { cert: path.relative(home, certPath), key: path.relative(home, keyPath), fingerprint, made: true };
}

async function askClaude(p, env) {
  const current = env.CLAUDE_CODE_OAUTH_TOKEN ? 'token' : env.ANTHROPIC_API_KEY ? 'key' : claudeLoginExists() ? 'login' : 'token';
  const options = [
    { value: 'token', label: 'A Claude subscription token. Make one with "claude setup-token" on any machine with Claude Code.' },
    { value: 'key', label: 'An Anthropic API key, from console.anthropic.com' },
  ];
  if (claudeLoginExists()) options.push({ value: 'login', label: "This machine's own Claude Code login (in ~/.claude)" });
  const how = await p.choose('\nHow should Namu sign in to Claude?', options, current);
  if (how === 'login') return {};
  if (how === 'token') {
    const token = await p.ask('Claude token', {
      secret: true,
      fallback: env.CLAUDE_CODE_OAUTH_TOKEN,
      check: (value) => (/^sk-ant-\S+$/.test(value) ? null : 'That isn\'t a Claude token: they start with "sk-ant-".'),
    });
    return { CLAUDE_CODE_OAUTH_TOKEN: token };
  }
  const key = await p.ask('Anthropic API key', {
    secret: true,
    fallback: env.ANTHROPIC_API_KEY,
    check: (value) => (/^sk-ant-\S+$/.test(value) ? null : 'That isn\'t an API key: they start with "sk-ant-".'),
  });
  return { ANTHROPIC_API_KEY: key };
}

async function askMongo(p, current, { docker }) {
  p.say('\nNamu keeps its memory in MongoDB, which must be a replica set (one node is fine).');
  let fallback = current || DEFAULT_MONGO_URI;
  for (;;) {
    const uri = await p.ask('MongoDB URI', { fallback, check: (value) => (/^mongodb(\+srv)?:\/\//.test(value) ? null : 'It starts with mongodb:// or mongodb+srv://') });
    try {
      const { setName } = await checkMongo(uri);
      p.say(`  Connected: replica set "${setName}".`);
      return uri;
    } catch (err) {
      p.say(`  Can't use it: ${err.message}`);
      if (err.steps) {
        p.say('  To fix it, on the machine running MongoDB:');
        for (const step of err.steps) p.say(`    ${step}`);
      }
    }
    if (docker && uri === DEFAULT_MONGO_URI && (await p.confirm('Start MongoDB for Namu in Docker on this machine?', true))) {
      try {
        const started = await startDockerMongo({ log: (line) => p.say(`  ${line}`) });
        p.say('  MongoDB is running in Docker, as a replica set, and only this machine can reach it.');
        return started;
      } catch (err) {
        p.say(`  That didn't work: ${err.stderr?.trim() || err.message}`);
      }
    } else if (!docker && uri === DEFAULT_MONGO_URI) {
      p.say('  To run one with Docker, install Docker and run setup again, or run:');
      for (const command of dockerMongoCommands()) p.say(`    ${command}`);
    }
    if (await p.confirm('Keep this URI anyway, and fix MongoDB later?', false)) return uri;
    fallback = uri;
  }
}

async function askEmail(p, env, why) {
  if (!(await p.confirm(`\n${why}`, Boolean(env.AGENT_SMTP_HOST)))) return {};
  p.say('The agent picks only the subject, text and attachments. Every email goes to one address of yours.');
  const host = await p.ask('SMTP server', { fallback: env.AGENT_SMTP_HOST, check: (v) => (v ? null : 'Required.') });
  const port = await p.ask('SMTP port', { fallback: env.AGENT_SMTP_PORT || '465', hint: '465 is TLS from the start; others use STARTTLS', check: (v) => (/^\d+$/.test(v) ? null : 'A number.') });
  const user = await p.ask('SMTP user name', { fallback: env.AGENT_SMTP_USER, check: (v) => (v ? null : 'Required.') });
  const pass = await p.ask('SMTP password', { secret: true, fallback: env.AGENT_SMTP_PASS, check: (v) => (v ? null : 'Required.') });
  const to = await p.ask('Your email address, where it all goes', { fallback: env.AGENT_EMAIL_TO, check: (v) => (/^[^@\s]+@[^@\s]+$/.test(v) ? null : 'An email address.') });
  const from = await p.ask('From address', { fallback: env.AGENT_EMAIL_FROM || user });
  return {
    AGENT_SMTP_HOST: host,
    AGENT_SMTP_PORT: port,
    AGENT_SMTP_USER: user,
    AGENT_SMTP_PASS: pass,
    AGENT_EMAIL_TO: to,
    AGENT_EMAIL_FROM: from === user ? undefined : from,
  };
}

async function askGoriUrl(p, current) {
  return p.ask('gori server URL', {
    fallback: current,
    hint: 'like wss://gori.example.com:8443',
    check: (value) => parseGoriUrl(value).problem ?? null,
  });
}

// The server's fingerprint, read from the server and confirmed by the person.
async function askServerTrust(p, home, url, cert, current) {
  if (current.ca) {
    p.say(`  Trusting the gori server through the CA file ${current.ca}, as before.`);
    return { ca: current.ca };
  }
  let seen = null;
  try {
    seen = await fetchServerFingerprint(url, { cert: fs.readFileSync(path.resolve(home, cert.cert)), key: fs.readFileSync(path.resolve(home, cert.key)) });
  } catch (err) {
    p.say(`  Couldn't read the server's certificate: ${err.message}`);
  }
  if (seen && current.fingerprint && seen !== current.fingerprint.replace(/:/g, '').toLowerCase()) {
    p.say(`  WARNING: the server's certificate isn't the one these settings trusted before. Only accept the new one if you replaced it.`);
  }
  if (seen) {
    p.say(`  The server presents a certificate with the SHA-256 fingerprint\n    ${formatFingerprint(seen)}`);
    p.say('  Check that it\'s yours: on the gori server, "gori fingerprint <its certificate>" prints the same.');
  }
  const answer = await p.ask(seen ? 'Trust it? Press Enter, or paste the fingerprint you expected' : "The gori server's certificate fingerprint", {
    fallback: seen ? 'yes' : current.fingerprint,
    showFallback: !seen,
    check: (value) => (value === 'yes' || /^[0-9a-fA-F]{64}$/.test(value.replace(/:/g, '')) ? null : 'A SHA-256 fingerprint: 64 hex digits, with or without colons.'),
  });
  const fingerprint = answer === 'yes' ? seen : answer.replace(/:/g, '').toLowerCase();
  if (seen && fingerprint !== seen) throw new Error("The fingerprint you expected isn't the one the server presents. Nothing was saved: check the URL, and that nothing is in between.");
  return { fingerprint };
}

function printRegistration(p, items, { chat } = {}) {
  p.say('\nRegister on the gori server. Run these where its registry is (gori-server\'s "gori" command):');
  for (const item of items) for (const command of registerCommands(item)) p.say(`  ${command}`);
  if (chat) p.say(`\nOr, if Namu is a gori admin, tell it in chat:\n  ${chat}`);
  p.say('Until then, Namu keeps trying to connect every 30 seconds. "namu doctor" prints these again.');
}

async function offerServices(p, home, names) {
  if (names.length === 0) return;
  if (!(await systemdAvailable())) {
    p.say('\nTo run it, keep these running (systemd services aren\'t available here):');
    for (const name of names) p.say(`  namu start ${name}`);
    return;
  }
  const units = names.map(unitName).join(', ');
  if (!(await p.confirm(`\nInstall and (re)start the services ${units}, so they run at boot?`, true))) {
    p.say('Later: "namu service install".');
    return;
  }
  const note = await installServices(names, home, (line) => p.say(line));
  if (note) p.say(note);
  p.say('Their logs: "namu logs <name>", such as "namu logs ' + names[0] + '".');
}

async function confirmSave(p, file) {
  if (await p.confirm(`\nSave these settings to ${file}?`, true)) return true;
  p.say('Nothing was saved.');
  return false;
}

async function setupAgent(p, home, { docker }) {
  const file = path.join(home, AGENT_ENV);
  const env = readEnvFile(file);
  p.say(`Setting up Namu, the agent you talk to. Its settings go in ${file}.`);

  const claude = await askClaude(p, env);
  const mongo = await askMongo(p, env.AGENT_MONGO_URI, { docker });

  let telegram = {};
  if (await p.confirm('\nTalk to Namu on Telegram?', env.AGENT_TELEGRAM_TOKEN ? true : !env.AGENT_MONGO_URI)) {
    p.say('Make a bot with @BotFather in Telegram, and paste its token.');
    let token;
    let bot;
    for (;;) {
      token = await p.ask('Bot token', { secret: true, fallback: env.AGENT_TELEGRAM_TOKEN, check: (v) => (/^\d+:[\w-]+$/.test(v) ? null : 'A bot token looks like 123456:ABC-DEF...') });
      try {
        bot = await telegramBot(token);
        p.say(`  That's @${bot}.`);
        break;
      } catch (err) {
        p.say(`  Telegram didn't accept it: ${err.message}`);
      }
    }
    p.say('Only the Telegram users you allow can talk to Namu.');
    let users = await p.ask('Allowed Telegram user ids, comma-separated', {
      fallback: env.AGENT_TELEGRAM_USERS,
      hint: 'Enter alone to find yours by messaging the bot',
      check: (v) => (v === '' || /^\d+(\s*,\s*\d+)*$/.test(v) ? null : 'Numeric ids, separated by commas.'),
    });
    while (!users) {
      p.say(`  Send any message to @${bot} from your Telegram account. Waiting up to 2 minutes...`);
      let who = null;
      try {
        who = await waitForTelegramUser(token, 120);
      } catch (err) {
        p.say(`  Couldn't read the bot's messages: ${err.message}${err.status === 409 ? ' (is the bot already running somewhere? Stop it, or type the id)' : ''}`);
      }
      if (who && (await p.confirm(`  Allow ${who.name}${who.username ? ` (@${who.username})` : ''}, id ${who.id}?`, true))) users = String(who.id);
      else users = await p.ask('Allowed Telegram user ids, comma-separated', { hint: 'Enter alone to try again', check: (v) => (v === '' || /^\d+(\s*,\s*\d+)*$/.test(v) ? null : 'Numeric ids, separated by commas.') });
    }
    telegram = { AGENT_TELEGRAM_TOKEN: token, AGENT_TELEGRAM_USERS: users.replace(/\s+/g, '') };
  }

  const tasks = await p.confirm('\nRun scheduled tasks in the background (the task loop)?', true);
  const email = await askEmail(p, env, 'Let Namu email you?');

  let viewer = {};
  if (await p.confirm('\nRun the web viewer, a read-only website for browsing Namu\'s memory?', Boolean(env.AGENT_VIEWER_PORT))) {
    const host = await p.ask('Listen on address', { fallback: env.AGENT_VIEWER_HOST || '127.0.0.1', hint: '0.0.0.0 for every network' });
    const port = await p.ask('Port', { fallback: env.AGENT_VIEWER_PORT || '8444', check: (v) => (/^\d+$/.test(v) ? null : 'A number.') });
    viewer = { AGENT_VIEWER_HOST: host, AGENT_VIEWER_PORT: port };
  }

  let gori = {};
  let registration = null;
  if (await p.confirm('\nConnect to a gori server, so Namu can give jobs to Namutgajis on other machines?', Boolean(env.AGENT_GORI_URL))) {
    const goriLib = await loadGori();
    const url = await askGoriUrl(p, env.AGENT_GORI_URL);
    const network = await p.ask('gori network', { fallback: env.AGENT_GORI_NETWORK || 'namu', check: checkName(64) });
    const existingName = env.AGENT_GORI_TELEGRAM_CERT ?? env.AGENT_GORI_REPL_CERT;
    const base = await p.ask('A name for this Namu on gori', {
      fallback: existingName ? path.basename(existingName, '.pem').replace(/-(telegram|repl|tasks|background)$/, '') : 'namu',
      hint: 'its clients are <name>-telegram, <name>-repl and <name>-tasks',
      check: checkName(40),
    });
    const clients = [...(telegram.AGENT_TELEGRAM_TOKEN ? [['telegram', 'telegram']] : []), ['repl', 'repl'], ...(tasks ? [['background', 'tasks']] : [])];
    const made = [];
    for (const [client, suffix] of clients) {
      const VAR = client.toUpperCase();
      const cert = await ensureCert(home, goriLib, `${base}-${suffix}`, { cert: env[`AGENT_GORI_${VAR}_CERT`], key: env[`AGENT_GORI_${VAR}_KEY`] });
      gori[`AGENT_GORI_${VAR}_CERT`] = cert.cert;
      gori[`AGENT_GORI_${VAR}_KEY`] = cert.key;
      made.push({ client, name: path.basename(cert.cert, '.pem'), ...cert });
    }
    const trust = await askServerTrust(p, home, url, made[0], { ca: env.AGENT_GORI_CA, fingerprint: env.AGENT_GORI_SERVER_FINGERPRINT });
    const admin = await p.confirm(
      `Make Namu's chat clients gori admins, so it can register the Namutgajis you create by chatting with it?`,
      true,
    );
    gori = { AGENT_GORI_URL: url, AGENT_GORI_CA: trust.ca, AGENT_GORI_SERVER_FINGERPRINT: trust.fingerprint, AGENT_GORI_NETWORK: network, ...gori };
    registration = made.map(({ client, name, fingerprint }) => ({ name, fingerprint, network, admin: admin && client !== 'background' }));
  }

  if (!(await confirmSave(p, file))) return null;
  const managed = /^(CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|AGENT_MONGO_URI|AGENT_TELEGRAM_|AGENT_SMTP_|AGENT_EMAIL_|AGENT_VIEWER_(HOST|PORT)$|AGENT_GORI_)/;
  writeEnvFile(
    file,
    renderEnv({
      header: ['Namu, the agent. Written by "namu setup": run it again to change these.', 'Relative paths are relative to this folder.'],
      sections: [
        { title: 'Claude', vars: claude },
        { title: 'MongoDB, a replica set', vars: { AGENT_MONGO_URI: mongo } },
        { title: 'Telegram', vars: telegram },
        { title: 'Email to you', vars: email },
        { title: 'Web viewer', vars: viewer },
        { title: 'gori, for Namutgajis', vars: gori },
      ],
      extra: Object.fromEntries(Object.entries(env).filter(([key]) => !managed.test(key))),
    }),
  );
  p.say(`Saved ${file}.`);
  if (registration) printRegistration(p, registration);

  const services = configuredServices(home).filter((name) => name !== 'manager' && (name !== 'tasks' || tasks));
  await offerServices(p, home, services);
  p.say('\nTalk to Namu in this terminal with "namu start repl". Check everything with "namu doctor".');
  return { file, services };
}

async function setupManager(p, home, { docker }) {
  const file = path.join(home, MANAGER_ENV);
  const env = readEnvFile(file);
  p.say(`Setting up a Namutgaji manager. Its settings go in ${file}.`);
  p.say('It runs worker agents, Namutgajis, that a Namu elsewhere gives jobs to over gori.');

  const claude = await askClaude(p, env);
  const mongo = await askMongo(p, env.NAMUTGAJI_MONGO_URI, { docker });

  const goriLib = await loadGori();
  p.say('');
  const url = await askGoriUrl(p, env.NAMUTGAJI_GORI_URL);
  const network = await p.ask('gori network', { fallback: env.NAMUTGAJI_GORI_NETWORK || 'namu', check: checkName(64) });
  p.say('Each manager on a gori server needs its own short name. Its Namutgajis are called <name>.<their name>.');
  const prefix = await p.ask("This manager's name", { fallback: env.NAMUTGAJI_CHILD_PREFIX || hostPrefix(), check: checkName(MAX_PREFIX) });
  const callers = await p.ask('The gori names allowed to give it jobs, comma-separated', {
    fallback: env.NAMUTGAJI_CALLERS || 'namu-telegram,namu-repl,namu-tasks',
    hint: "your Namu's clients",
    check: (v) => (v.split(',').every((name) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name.trim())) ? null : 'gori names, separated by commas.'),
  });
  const hostDescription = await p.ask('What this machine is, for its description (optional)', { fallback: env.NAMUTGAJI_HOST_DESCRIPTION || '' });
  const catalog = await p.ask('Your own tool catalog module (optional)', {
    fallback: env.NAMUTGAJI_CATALOG || '',
    hint: 'a .js file; see "Your own tools" in the docs',
    check: (v) => (!v || fs.existsSync(path.resolve(home, v)) ? null : `There's no file ${path.resolve(home, v)}.`),
  });
  const email = await askEmail(p, env, 'Give its Namutgajis the email tool, to email you?');

  const name = env.NAMUTGAJI_NAME || `${prefix}.manager`;
  const cert = await ensureCert(home, goriLib, name, { cert: env.NAMUTGAJI_GORI_CERT, key: env.NAMUTGAJI_GORI_KEY });
  const trust = await askServerTrust(p, home, url, cert, { ca: env.NAMUTGAJI_GORI_CA, fingerprint: env.NAMUTGAJI_GORI_SERVER_FINGERPRINT });

  if (!(await confirmSave(p, file))) return null;
  const managed = /^(CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|NAMUTGAJI_(MONGO_URI|GORI_|CALLERS|CHILD_PREFIX|HOST_DESCRIPTION|CATALOG)|AGENT_SMTP_|AGENT_EMAIL_)/;
  const callerList = callers.split(',').map((c) => c.trim()).filter(Boolean);
  writeEnvFile(
    file,
    renderEnv({
      header: ['A Namutgaji manager. Written by "namu setup": run it again to change these.', 'Relative paths are relative to this folder.'],
      sections: [
        { title: 'Claude', vars: claude },
        { title: 'MongoDB, a replica set', vars: { NAMUTGAJI_MONGO_URI: mongo } },
        {
          title: 'gori',
          vars: {
            NAMUTGAJI_GORI_URL: url,
            NAMUTGAJI_GORI_CA: trust.ca,
            NAMUTGAJI_GORI_SERVER_FINGERPRINT: trust.fingerprint,
            NAMUTGAJI_GORI_NETWORK: network,
            NAMUTGAJI_GORI_CERT: cert.cert,
            NAMUTGAJI_GORI_KEY: cert.key,
          },
        },
        { title: 'The manager', vars: { NAMUTGAJI_CHILD_PREFIX: prefix, NAMUTGAJI_CALLERS: callerList.join(','), NAMUTGAJI_HOST_DESCRIPTION: hostDescription, NAMUTGAJI_CATALOG: catalog } },
        { title: 'Email to you, for the email tool', vars: email },
      ],
      extra: Object.fromEntries(Object.entries(env).filter(([key]) => !managed.test(key))),
    }),
  );
  p.say(`Saved ${file}.`);
  const item = { name, fingerprint: cert.fingerprint, network, callers: callerList };
  printRegistration(p, [item], { chat: chatRequest(item) });
  await offerServices(p, home, ['manager']);
  p.say(`\nOnce it's registered, Namu sees ${name} with list_namutgajis. Check everything here with "namu doctor".`);
  return { file, services: ['manager'] };
}

export async function setup({ home, role, prompter }) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const docker = await hasCommand('docker', ['version', '--format', '{{.Server.Version}}']);
  const p = prompter;
  if (!role) {
    const hasAgent = fs.existsSync(path.join(home, AGENT_ENV));
    const hasManager = fs.existsSync(path.join(home, MANAGER_ENV));
    role = await p.choose(
      'What should this machine run?',
      [
        { value: 'agent', label: 'Namu, the agent you talk to (on a machine you trust)' },
        { value: 'manager', label: 'A Namutgaji manager, running worker agents for a Namu elsewhere' },
      ],
      hasManager && !hasAgent ? 'manager' : 'agent',
    );
  }
  p.say('');
  return role === 'manager' ? setupManager(p, home, { docker }) : setupAgent(p, home, { docker });
}
