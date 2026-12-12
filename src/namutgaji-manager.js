import { fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import gori from 'gori-server';
import { z } from 'zod';
import { handle } from './mcp.js';
import { loadCatalog } from './namutgaji-catalog.js';
import { defaultDbName, Namutgaji } from './namutgaji.js';

// The Namutgaji manager: a Namutgaji that defines other Namutgajis, and runs them
// as child processes on this host (namutgaji-child.js). It has every tool in the
// catalog, and a definition picks some of them; the management tools here are
// never inherited. It doesn't register anyone on gori: define_namutgaji makes a
// certificate and returns the commands for a person to register it.
//
// Settings: those of every Namutgaji (see namutgaji.js), plus
//   NAMUTGAJI_CHILD_PREFIX      required: this manager's own short name, such as "pi".
//                               Children are named with it: "pi.haiku-poet". gori names
//                               are unique across a server, so give each manager its own.
//   NAMUTGAJI_NAME              its gori name, "<prefix>.manager" by default
//   NAMUTGAJI_HOST_DESCRIPTION  what this host is, for its description; the host name by default
//   NAMUTGAJI_MANAGER_DATA      where children's certificates go, ./namutgaji-data by default
//   NAMUTGAJI_CATALOG           a module of your own tool catalog entries, merged with
//                               the built-in ones (see namutgaji-catalog.js)
// Children get the same gori server, MongoDB server and callers, each with its
// own certificate and database.

const DEFINITION_TYPE = 'namutgaji_definition';
const CHILD_SCRIPT = fileURLToPath(new URL('./namutgaji-child.js', import.meta.url));
// For child names and the prefix. With the "." between them, a full name fits
// gori's 64 characters.
const CHILD_NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_CHILD_NAME = 48;
const MAX_PREFIX = 15;
const SPAWN_WAIT_MS = 60_000;
const STOP_WAIT_MS = 15_000;
const CERT_DAYS = 3650;
// What a child needs from this process's environment, and nothing else.
const CHILD_ENV = /^(NAMUTGAJI_|AGENT_SMTP_|AGENT_EMAIL_|CLAUDE_|ANTHROPIC_|NODE_EXTRA_CA_CERTS$|PATH$|HOME$|USER$|TZ$|LANG$)/;

// The definition type, whose tools can only be names from this catalog.
const definitionTypes = (catalogNames) => [
  {
    name: DEFINITION_TYPE,
    description: 'A Namutgaji this manager defined. Its content is { name, description, instructions, tools, fingerprint, enabled }.',
    schema: {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 64 },
        description: { type: 'string', minLength: 1, maxLength: 4096 },
        instructions: { type: 'string' },
        tools: { type: 'array', items: { enum: catalogNames } },
        fingerprint: { type: 'string', minLength: 64, maxLength: 64 },
        enabled: { type: 'boolean' },
      },
      required: ['name', 'description', 'instructions', 'tools', 'fingerprint', 'enabled'],
    },
  },
];

const DEFINITION_NOTE =
  'namutgaji_definition is a reserved entity type for the Namutgajis you have defined, with content {"name", "description", "instructions", "tools", "fingerprint", "enabled"}. name is its full gori name, with your prefix. enabled says whether it should be running, so it starts again when you restart. Create, start, stop and remove them only with define_namutgaji, spawn_namutgaji, stop_namutgaji and remove_namutgaji. To change a description, instructions or tools, use update_entity: it takes effect the next time it is spawned. Never change name or fingerprint.';

const instructionsFor = (prefix) => `You define, start and stop other Namutgajis for the agents that send you jobs.

When a job asks for a new Namutgaji, check list_namutgajis first so you don't make a duplicate. Choose a short name, a description that tells callers what it does and when to use it, instructions for its role, and only the catalog tools it needs. The name you choose gets this manager's prefix: "haiku-poet" is registered on gori as "${prefix}.haiku-poet", and that full name is the one callers use.

A new Namutgaji can't connect until the person registers it on the gori server, and you can't do that yourself. define_namutgaji returns its fingerprint and the commands to run, and they also go back to whoever sent the job, exactly. Say in your reply that it needs registering, then spawning with spawn_namutgaji, which you can do now: it will connect within 30 seconds of being registered.`;

const coded = (code, message) => Object.assign(new Error(message), { code });

function registrationFor({ name, fingerprint }, network, callers) {
  return {
    name,
    fingerprint,
    network,
    commands: [
      `npx gori register ${fingerprint} --name ${name} --network ${network}`,
      `npx gori allow ${name} from ${callers.join(' ')}`,
      `npx gori allow ${name} call --none`,
      `npx gori allow ${name} send --none`,
      `npx gori allow ${name} publish --none`,
    ],
    note: 'Run these where the gori registry lives. The first one authorizes the certificate; the others let only the callers reach it, and stop it calling, messaging or publishing to anyone. Or, as a gori admin, send goriRegister to gori\'s register method: it does the same in one step.',
    // The same, as input for the register method of gori's admin agent.
    goriRegister: { name, fingerprint, allow: { from: callers, call: [], send: [], publish: [] } },
  };
}

// The child processes, by name.
class Children {
  #dataDir;
  #env;
  #running = new Map();
  #ended = new Map();

  // catalogPath is the user's catalog, if any, so children load the same one.
  constructor({ dataDir, env, catalogPath }) {
    this.#dataDir = dataDir;
    this.#env = { ...env };
    delete this.#env.NAMUTGAJI_CATALOG;
    if (catalogPath) this.#env.NAMUTGAJI_CATALOG = catalogPath;
  }

  certPrefix(name) {
    return path.join(this.#dataDir, name, name);
  }

  status(name) {
    const state = this.#running.get(name);
    if (state) {
      const { child, connected, since, lastError } = state;
      return { running: true, pid: child.pid, connected, since, ...(lastError ? { lastError } : {}) };
    }
    return { running: false, ...(this.#ended.has(name) ? { lastEnded: this.#ended.get(name) } : {}) };
  }

  // Starts it, and resolves with the first thing it says: { type: 'ready' },
  // { type: 'connect_error', code, message } or { type: 'failed', code, message }.
  spawn({ name, description, instructions, tools }) {
    if (this.#running.has(name)) return Promise.resolve({ type: 'already_running' });
    const prefix = this.certPrefix(name);
    const env = Object.fromEntries(Object.entries(this.#env).filter(([key]) => CHILD_ENV.test(key)));
    delete env.NAMUTGAJI_NAME;
    Object.assign(env, {
      NAMUTGAJI_DEFINITION: JSON.stringify({ name, description, instructions, tools }),
      NAMUTGAJI_GORI_CERT: `${prefix}.pem`,
      NAMUTGAJI_GORI_KEY: `${prefix}-key.pem`,
      NAMUTGAJI_MONGO_DB: defaultDbName(name),
    });
    const child = fork(CHILD_SCRIPT, [], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    for (const stream of [child.stdout, child.stderr]) {
      readline.createInterface({ input: stream }).on('line', (line) => console.log(`[${name}] ${line}`));
    }
    const state = { child, connected: false, since: new Date().toISOString(), lastError: null };
    this.#running.set(name, state);
    this.#ended.delete(name);

    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ type: 'timeout' }), SPAWN_WAIT_MS);
      const first = (message) => {
        clearTimeout(timer);
        resolve(message);
      };
      child.on('message', (message) => {
        if (message.type === 'ready') {
          state.connected = true;
          state.lastError = null;
        } else {
          state.connected = false;
          state.lastError = `${message.code ?? 'ERROR'}: ${message.message}`;
        }
        first(message);
      });
      child.once('exit', (code, signal) => {
        this.#running.delete(name);
        this.#ended.set(name, { at: new Date().toISOString(), code, signal, ...(state.lastError ? { lastError: state.lastError } : {}) });
        first({ type: 'failed', code: 'EXITED', message: state.lastError ?? `exited with ${signal ?? code}` });
      });
    });
  }

  async stop(name) {
    const child = this.#running.get(name)?.child;
    if (!child) return false;
    // Ctrl+C reaches the children too, so it may be gone already.
    if (child.exitCode !== null || child.signalCode !== null) return true;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), STOP_WAIT_MS);
    await exited;
    clearTimeout(timer);
    return true;
  }

  stopAll() {
    return Promise.all([...this.#running.keys()].map((name) => this.stop(name)));
  }
}

async function findDefinition(tok, name) {
  const [definition] = await tok.entities.find({ type: DEFINITION_TYPE, where: { name }, limit: 1, withContent: true });
  return definition ?? null;
}

async function requireDefinition(tok, name) {
  const definition = await findDefinition(tok, name);
  if (definition) return definition;
  const all = await tok.entities.find({ type: DEFINITION_TYPE, withContent: true, limit: 100 });
  throw coded('NOT_FOUND', `No Namutgaji "${name}". Defined: ${all.map((d) => d.content.name).join(', ') || 'none yet'}`);
}

function setEnabled(tok, definition, enabled) {
  if (definition.content.enabled === enabled) return definition;
  return tok.entities.update(
    definition.key,
    { content: { ...definition.content, enabled }, source: 'The Namutgaji manager' },
    { expectedVersion: definition.version },
  );
}

function managementTools({ catalog, children, callers, managerName, prefix, env }) {
  const networkOf = (namutgaji) => namutgaji.gori?.network ?? env.NAMUTGAJI_GORI_NETWORK ?? '<network>';
  const fullName = (name) => (name.startsWith(`${prefix}.`) ? name : `${prefix}.${name}`);
  const nameArg = z.string().min(1).describe(`Its name, with or without the "${prefix}." prefix.`);
  const catalogList = catalog.names.map((name) => `"${name}" (${catalog.entries[name].description})`).join(', ');

  return [
    ({ tok }) =>
      tool(
        'list_namutgajis',
        'List the Namutgajis you have defined, and whether each is running and connected to gori.',
        {},
        handle(async () => {
          const definitions = await tok.entities.find({ type: DEFINITION_TYPE, withContent: true, limit: 100 });
          return definitions.map(({ key, version, content: { name, description, tools, fingerprint, enabled } }) => ({
            key, version, name, description, tools, fingerprint, enabled, process: children.status(name),
          }));
        }),
      ),
    ({ tok, job, namutgaji }) =>
      tool(
        'define_namutgaji',
        `Define a new Namutgaji, with a Tree of Knowledge of its own and tools from the catalog: ${catalogList}. Makes its certificate and returns its fingerprint and the commands to register it on the gori server, which also go back to whoever sent this job, exactly. It can't connect until a person runs them.`,
        {
          name: z
            .string()
            .min(1)
            .max(MAX_CHILD_NAME)
            .regex(CHILD_NAME_PATTERN, 'Use lowercase letters, digits and single hyphens, like "stock-analyst"')
            .describe(`A short name. It is registered as "${prefix}." followed by this.`),
          description: z.string().min(1).max(4096).describe('What it does and when to use it, for the agents that give it jobs.'),
          instructions: z.string().default('').describe('Its role and how to work, ahead of every job.'),
          tools: z.array(z.enum(catalog.names)).default([]),
        },
        handle(async ({ name: shortName, description, instructions, tools }) => {
          const name = `${prefix}.${shortName}`;
          if (name === managerName) throw coded('INVALID_NAME', `${name} is this manager's own name`);
          if (await findDefinition(tok, name)) throw coded('DUPLICATE', `There is already a Namutgaji "${name}"`);
          // Names are unique across the gori server. This sees this network only;
          // gori register refuses a name taken anywhere else.
          if (namutgaji.gori?.connected && (await namutgaji.gori.agents()).some((agent) => agent.name === name)) {
            throw coded('DUPLICATE', `gori already has an agent named "${name}"`);
          }
          fs.mkdirSync(path.dirname(children.certPrefix(name)), { recursive: true, mode: 0o700 });
          const { fingerprint } = gori.generateCert(children.certPrefix(name), { commonName: name, days: CERT_DAYS });
          const content = { name, description, instructions, tools: [...new Set(tools)], fingerprint, enabled: false };
          const definition = await tok.entities.create({
            type: DEFINITION_TYPE,
            summary: `Namutgaji ${name}: ${description}`.slice(0, 200),
            content,
            source: `Defined in a job from ${job.caller}`,
          });
          const registration = registrationFor(content, networkOf(namutgaji), callers);
          job.attach({ registration });
          return { key: definition.key, name, registration, next: 'The person registers it with these commands; spawn it with spawn_namutgaji.' };
        }),
      ),
    ({ tok, job, namutgaji }) =>
      tool(
        'spawn_namutgaji',
        'Start a Namutgaji you defined, as a process on this host, and keep it running across restarts until stop_namutgaji. If it isn\'t registered on gori yet, it waits and connects within 30 seconds of being registered.',
        { name: nameArg },
        handle(async ({ name: given }) => {
          const name = fullName(given);
          const definition = await requireDefinition(tok, name);
          catalog.resolve(definition.content.tools);
          const first = await children.spawn(definition.content);
          if (first.type === 'failed') throw coded(first.code ?? 'SPAWN_FAILED', first.message);
          await setEnabled(tok, definition, true);
          if (first.type === 'ready' || first.type === 'already_running') return { name, status: 'running', connected: true };
          if (first.code === 'UNREGISTERED') {
            const registration = registrationFor(definition.content, networkOf(namutgaji), callers);
            job.attach({ registration });
            return { name, status: 'running, waiting to be registered on gori', registration };
          }
          return { name, status: 'running, not connected to gori yet', ...(first.message ? { error: `${first.code}: ${first.message}` } : {}) };
        }),
      ),
    ({ tok }) =>
      tool(
        'stop_namutgaji',
        'Stop a running Namutgaji. It stays defined and stopped until spawn_namutgaji.',
        { name: nameArg },
        handle(async ({ name: given }) => {
          const name = fullName(given);
          const definition = await requireDefinition(tok, name);
          const stopped = await children.stop(name);
          await setEnabled(tok, definition, false);
          return { name, status: stopped ? 'stopped' : 'was not running' };
        }),
      ),
    ({ tok }) =>
      tool(
        'remove_namutgaji',
        'Stop a Namutgaji, delete its definition and certificate, and say how to unregister it from gori. Its own Tree of Knowledge is kept.',
        { name: nameArg },
        handle(async ({ name: given }) => {
          const name = fullName(given);
          const definition = await requireDefinition(tok, name);
          await children.stop(name);
          await tok.entities.remove(definition.key, { expectedVersion: definition.version });
          fs.rmSync(path.dirname(children.certPrefix(name)), { recursive: true, force: true });
          return {
            name,
            status: 'removed',
            unregister: `npx gori unregister ${name}`,
            keptDatabase: defaultDbName(name),
          };
        }),
      ),
  ];
}

const env = process.env;
const prefix = env.NAMUTGAJI_CHILD_PREFIX ?? '';
if (!CHILD_NAME_PATTERN.test(prefix) || prefix.length > MAX_PREFIX) {
  console.error(
    `Set NAMUTGAJI_CHILD_PREFIX to a short name for this manager, such as "pi": up to ${MAX_PREFIX} lowercase letters, digits and single hyphens. Its Namutgajis are named with it, like "pi.haiku-poet", so every manager on a gori server needs a different one.`,
  );
  process.exit(1);
}
const name = env.NAMUTGAJI_NAME || `${prefix}.manager`;
const host = env.NAMUTGAJI_HOST_DESCRIPTION || `the host "${os.hostname()}"`;
const callers = (env.NAMUTGAJI_CALLERS ?? '').split(',').map((caller) => caller.trim()).filter(Boolean);
let catalog;
try {
  catalog = await loadCatalog(env);
} catch (err) {
  console.error(err.code === 'BAD_CATALOG' ? err.message : `NAMUTGAJI_CATALOG: couldn't load ${env.NAMUTGAJI_CATALOG}: ${err.message}`);
  process.exit(1);
}
if (catalog.path) console.log(`Tool catalog: the built-in entries merged with ${catalog.path}`);
for (const replaced of catalog.replaced) console.log(`Tool catalog: ${catalog.path} replaces the built-in "${replaced}"`);
console.log(`Tool catalog entries: ${catalog.names.join(', ')}`);
const everything = catalog.resolve(catalog.names);
const children = new Children({ dataDir: path.resolve(env.NAMUTGAJI_MANAGER_DATA || 'namutgaji-data'), env, catalogPath: catalog.path });

const manager = new Namutgaji({
  name,
  description: `A manager: defines new Namutgajis, worker agents with their own memory and tools, and starts and stops them on ${host}. The ones it makes are named "${prefix}.<name>". Give it a job such as "create a Namutgaji that summarizes market news", "spawn ${prefix}.stock-analyst" or "list your Namutgajis".`,
  instructions: instructionsFor(prefix),
  tools: [...everything.tools, ...managementTools({ catalog, children, callers, managerName: name, prefix, env })],
  builtinTools: everything.builtinTools,
  reservedTypes: definitionTypes(catalog.names),
  treeNotes: [DEFINITION_NOTE],
});

const { fingerprint } = await manager.start();
console.log(`${name} is running. Its certificate fingerprint is ${fingerprint}.`);

// Start again whatever was running last time.
const tok = manager.tree.as({ client: 'namutgaji', id: name });
for (const definition of await tok.entities.find({ type: DEFINITION_TYPE, where: { enabled: true }, withContent: true, limit: 100 })) {
  children.spawn(definition.content).then((first) => {
    console.log(`Started ${definition.content.name}: ${first.type}${first.message ? ` (${first.code}: ${first.message})` : ''}`);
  });
}

async function shutdown() {
  await children.stopAll();
  await manager.stop();
  process.exit(0);
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
