import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { AGENT_ENV, MANAGER_ENV, readEnvFile } from '../home.js';

// Runs Namu's long-lived processes as systemd user services, so they start at
// boot and restart when they fail. One unit per process, named namu-<name>.

const run = promisify(execFile);
const BIN = fileURLToPath(new URL('../../bin/namu.js', import.meta.url));

// The processes that can run as services, and the env file each one reads.
export const SERVICES = {
  telegram: { envFile: AGENT_ENV, description: 'Namu on Telegram' },
  tasks: { envFile: AGENT_ENV, description: "Namu's scheduled tasks" },
  viewer: { envFile: AGENT_ENV, description: "Namu's Tree of Knowledge viewer" },
  manager: { envFile: MANAGER_ENV, description: 'A Namutgaji manager' },
};

export const unitName = (name) => `namu-${name}`;
const unitDir = () => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd', 'user');
const unitPath = (name) => path.join(unitDir(), `${unitName(name)}.service`);
const systemctl = (...args) => run('systemctl', ['--user', ...args], { timeout: 60_000 });

export async function systemdAvailable() {
  if (process.platform !== 'linux') return false;
  try {
    await systemctl('show-environment');
    return true;
  } catch {
    return false;
  }
}

// The services this home's settings call for.
export function configuredServices(home) {
  const agent = path.join(home, AGENT_ENV);
  const names = [];
  if (fs.existsSync(agent)) {
    const env = readEnvFile(agent);
    if (env.AGENT_TELEGRAM_TOKEN) names.push('telegram');
    names.push('tasks');
    if (env.AGENT_VIEWER_PORT) names.push('viewer');
  }
  if (fs.existsSync(path.join(home, MANAGER_ENV))) names.push('manager');
  return names;
}

// One argument of ExecStart, quoted for systemd.
const arg = (value) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;

export function renderUnit(name, home) {
  const { description } = SERVICES[name];
  return `# Written by "namu service install". Run it again after moving Node or Namu.
[Unit]
Description=${description} (${home})
Wants=network-online.target
After=network-online.target

[Service]
ExecStart=${[process.execPath, BIN, 'start', name, '--home', home].map(arg).join(' ')}
WorkingDirectory=${home.replace(/%/g, '%%')}
Environment=${arg(`PATH=${process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'}`)}
Restart=on-failure
RestartSec=10
# Long enough for running jobs to be recorded as cancelled.
TimeoutStopSec=60

[Install]
WantedBy=default.target
`;
}

// Writes, enables and (re)starts the units. Returns notes for the person.
export async function installServices(names, home, log = console.log) {
  fs.mkdirSync(unitDir(), { recursive: true });
  for (const name of names) {
    fs.writeFileSync(unitPath(name), renderUnit(name, home));
    log(`  wrote ${unitPath(name)}`);
  }
  await systemctl('daemon-reload');
  for (const name of names) {
    await systemctl('enable', `${unitName(name)}.service`);
    await systemctl('restart', `${unitName(name)}.service`);
    log(`  started ${unitName(name)}`);
  }
  return lingerNote();
}

// Services of a user stop when they log out, unless lingering is on.
async function lingerNote() {
  const user = os.userInfo().username;
  try {
    const { stdout } = await run('loginctl', ['show-user', user, '-p', 'Linger'], { timeout: 10_000 });
    if (/Linger=yes/.test(stdout)) return null;
    await run('loginctl', ['enable-linger', user], { timeout: 10_000 });
    return null;
  } catch {
    return `So that the services run at boot and after you log out, run:\n  sudo loginctl enable-linger ${user}`;
  }
}

export async function uninstallServices(names, log = console.log) {
  for (const name of names) {
    if (!fs.existsSync(unitPath(name))) continue;
    await systemctl('disable', '--now', `${unitName(name)}.service`).catch(() => {});
    fs.rmSync(unitPath(name));
    log(`  removed ${unitName(name)}`);
  }
  await systemctl('daemon-reload');
}

// [{ name, unit, installed, state, home }] for every service name.
export async function serviceStates() {
  const states = [];
  for (const name of Object.keys(SERVICES)) {
    const installed = fs.existsSync(unitPath(name));
    let state = 'not installed';
    let home = null;
    if (installed) {
      state = (await systemctl('is-active', `${unitName(name)}.service`).then((r) => r.stdout, (err) => err.stdout ?? '')).trim() || 'unknown';
      home = fs.readFileSync(unitPath(name), 'utf8').match(/"--home" "([^"]*)"/)?.[1] ?? null;
    }
    states.push({ name, unit: unitName(name), installed, state, home });
  }
  return states;
}

export function showLogs(name, follow) {
  const child = spawn('journalctl', ['--user', '-u', `${unitName(name)}.service`, '-n', '200', '--no-pager', ...(follow ? ['-f'] : [])], { stdio: 'inherit' });
  return new Promise((resolve) => child.on('exit', resolve));
}
