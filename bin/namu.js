#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_ENV, MANAGER_ENV, loadEnvFile, namuHome } from '../src/home.js';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const USAGE = `namu ${pkg.version}: an agent with a long-term memory, and the workers it hands jobs to.

Usage: namu <command> [--home <dir>]

  setup [agent|manager]     Ask for what this machine needs and save it. Run it again to change things.
                              agent    Namu, the agent you talk to
                              manager  a Namutgaji manager, running worker agents for a Namu elsewhere
  start <process>           Run one process in the foreground:
                              repl      talk to Namu in this terminal
                              telegram  Namu's Telegram bot
                              tasks     the scheduled task loop
                              viewer    the web viewer (viewer reset-auth forgets its authenticator)
                              manager   the Namutgaji manager
  service install [names]   Run processes as systemd user services, started at boot. Without names,
                            the ones the settings call for.
  service uninstall [names] Stop and remove them.
  service status            Show the services.
  logs <name> [-f]          Show a service's log; -f follows it.
  doctor [--claude]         Check the settings and what they point at. --claude also sends Claude
                            one tiny request.
  uproot [--out <file>]     Pack this Namu (settings, certificates, data, databases) into one
                            encrypted file, to move it to another machine.
  uproot --namutgaji <name> [--out <file>]
                            Pack just one Namutgaji this manager made, to move it to another manager.
  replant <file> [--force] [--mongo-uri <uri>] [--namutgaji-mongo-uri <uri>]
                            Restore a Namu from that file into the home folder.
                            For one Namutgaji: it joins this manager, renamed with this manager's
                            prefix; --name <name> picks another name, --keep-name keeps the old one.

The home folder holds the settings and data: --home, or NAMU_HOME, or ~/.namu.
Docs: ${pkg.homepage ?? 'see the docs folder of the namu-agent package'}
`;

// [process]: [module, env file]
const PROCESSES = {
  repl: ['../src/client-repl.js', AGENT_ENV],
  telegram: ['../src/client-telegram.js', AGENT_ENV],
  tasks: ['../src/task-loop.js', AGENT_ENV],
  viewer: ['../src/viewer/server.js', AGENT_ENV],
  manager: ['../src/namutgaji-manager.js', MANAGER_ENV],
};

function fail(message) {
  console.error(message);
  process.exit(1);
}

// Pulls "--home <dir>" (or --home=<dir>) out of the arguments.
function takeHome(args) {
  const rest = [];
  let home;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--home') home = args[++i];
    else if (args[i].startsWith('--home=')) home = args[i].slice('--home='.length);
    else rest.push(args[i]);
  }
  if (home === undefined && args.includes('--home')) fail('--home needs a folder');
  return { home, rest };
}

const { home: homeArg, rest } = takeHome(process.argv.slice(2));
if (homeArg) process.env.NAMU_HOME = path.resolve(homeArg);
const home = namuHome();
process.env.NAMU_HOME = home;
const [command, ...args] = rest;

async function start([name, ...extra]) {
  const entry = PROCESSES[name];
  if (!entry) fail(`namu start needs one of: ${Object.keys(PROCESSES).join(', ')}`);
  const [module, envFile] = entry;
  const file = path.join(home, envFile);
  if (!fs.existsSync(file)) {
    const needed = envFile === MANAGER_ENV ? 'NAMUTGAJI_GORI_URL' : 'AGENT_MONGO_URI';
    if (!process.env[needed]) fail(`There are no settings in ${file}. Run "namu setup${envFile === MANAGER_ENV ? ' manager' : ''}" first.`);
  }
  // Relative paths in the settings are relative to the home folder.
  process.chdir(home);
  loadEnvFile(file);
  const script = new URL(module, import.meta.url);
  process.argv = [process.argv[0], fileURLToPath(script), ...extra];
  await import(script);
}

async function service([action, ...names]) {
  const { SERVICES, configuredServices, installServices, serviceStates, systemdAvailable, uninstallServices } = await import('../src/cli/service.js');
  if (!['install', 'uninstall', 'status'].includes(action)) fail('Usage: namu service install|uninstall|status [names]');
  if (!(await systemdAvailable())) fail('systemd user services aren\'t available here. Run the processes with "namu start <process>" under your own supervisor.');
  const unknown = names.filter((name) => !SERVICES[name]);
  if (unknown.length > 0) fail(`Not a service: ${unknown.join(', ')}. Services: ${Object.keys(SERVICES).join(', ')}`);
  if (action === 'status') {
    for (const s of await serviceStates()) console.log(`${s.unit.padEnd(14)} ${s.state}${s.home ? `  (${s.home})` : ''}`);
    return;
  }
  if (action === 'uninstall') {
    const states = await serviceStates();
    await uninstallServices(names.length > 0 ? names : states.filter((s) => s.installed).map((s) => s.name));
    return;
  }
  const chosen = names.length > 0 ? names : configuredServices(home);
  if (chosen.length === 0) fail(`Nothing to install: there are no settings in ${home}. Run "namu setup" first.`);
  for (const name of chosen) {
    if (!fs.existsSync(path.join(home, SERVICES[name].envFile))) fail(`${name} needs ${path.join(home, SERVICES[name].envFile)}. Run "namu setup${name === 'manager' ? ' manager' : ''}" first.`);
  }
  const note = await installServices(chosen, home);
  if (note) console.log(note);
}

async function main() {
  switch (command) {
    case undefined:
    case 'help':
    case '-h':
    case '--help':
      process.stdout.write(USAGE);
      return;
    case '-v':
    case '--version':
      console.log(pkg.version);
      return;
    case 'setup': {
      const role = args[0];
      if (role && !['agent', 'manager'].includes(role)) fail('Usage: namu setup [agent|manager]');
      const { setup } = await import('../src/cli/setup.js');
      const { Prompter } = await import('../src/cli/prompt.js');
      const prompter = new Prompter();
      try {
        await setup({ home, role, prompter });
      } finally {
        prompter.close();
      }
      return;
    }
    case 'start':
      return start(args);
    case 'service':
      return service(args);
    case 'logs': {
      const { SERVICES, showLogs } = await import('../src/cli/service.js');
      const name = args.find((arg) => !arg.startsWith('-'));
      if (!SERVICES[name]) fail(`Usage: namu logs <${Object.keys(SERVICES).join('|')}> [-f]`);
      process.exitCode = await showLogs(name, args.includes('-f') || args.includes('--follow'));
      return;
    }
    case 'doctor': {
      const { doctor } = await import('../src/cli/doctor.js');
      const problems = await doctor({ home, claude: args.includes('--claude') });
      process.exitCode = problems > 0 ? 1 : 0;
      return;
    }
    case 'uproot':
    case 'replant':
      // They read and write the home folder themselves; file arguments stay
      // relative to where the command was run.
      process.argv = [process.argv[0], command, ...args];
      await import(`../src/${command}.js`);
      return;
    default:
      fail(`Unknown command "${command}". Run "namu help".`);
  }
}

main().catch((err) => fail(err.message));
