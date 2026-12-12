import fs from 'node:fs';
import path from 'node:path';
import { AGENT_ENV, MANAGER_ENV, readEnvFile } from '../home.js';

// The gori identities a home's settings use, and what an administrator runs on
// the gori server to register them. Nothing registers itself on gori.

const AGENT_CLIENTS = [
  { client: 'telegram', label: 'Telegram' },
  { client: 'repl', label: 'terminal' },
  { client: 'background', label: 'task loop' },
];

function fingerprintOf(file, gori) {
  try {
    return gori.fingerprintFromPem(fs.readFileSync(file));
  } catch {
    return null;
  }
}

// [{ role, client, name, fingerprint, admin, certPath }] for the certificates
// this home's env files name. `names` and `admins` say what each is registered
// as, since that lives on the gori server: setup knows them; doctor guesses from
// the file names.
export function identities(home, gori, { names = {}, admins = [] } = {}) {
  const found = [];
  const agent = readEnvFile(path.join(home, AGENT_ENV));
  if (agent.AGENT_GORI_URL) {
    for (const { client, label } of AGENT_CLIENTS) {
      const cert = agent[`AGENT_GORI_${client.toUpperCase()}_CERT`];
      if (!cert) continue;
      const certPath = path.resolve(home, cert);
      found.push({
        role: 'agent', client, label, certPath,
        name: names[client] ?? path.basename(certPath, '.pem'),
        fingerprint: fingerprintOf(certPath, gori),
        admin: admins.includes(client),
        network: agent.AGENT_GORI_NETWORK,
      });
    }
  }
  const manager = readEnvFile(path.join(home, MANAGER_ENV));
  if (manager.NAMUTGAJI_GORI_URL && manager.NAMUTGAJI_GORI_CERT) {
    const certPath = path.resolve(home, manager.NAMUTGAJI_GORI_CERT);
    found.push({
      role: 'manager', client: 'manager', label: 'Namutgaji manager', certPath,
      name: names.manager ?? manager.NAMUTGAJI_NAME ?? `${manager.NAMUTGAJI_CHILD_PREFIX}.manager`,
      fingerprint: fingerprintOf(certPath, gori),
      admin: false,
      network: manager.NAMUTGAJI_GORI_NETWORK,
      callers: (manager.NAMUTGAJI_CALLERS ?? '').split(',').map((c) => c.trim()).filter(Boolean),
    });
  }
  return found;
}

// The gori CLI commands that register one identity.
export function registerCommands({ name, fingerprint, network, admin, callers }) {
  const commands = [`gori register ${fingerprint} --name ${name} --network ${network ?? 'namu'}${admin ? ' --admin' : ''}`];
  if (callers) {
    // A manager: only Namu may reach it, and it reaches no one.
    if (callers.length > 0) commands.push(`gori allow ${name} from ${callers.join(' ')}`);
    commands.push(`gori allow ${name} call --none`, `gori allow ${name} send --none`, `gori allow ${name} publish --none`);
  }
  return commands;
}

// What to tell Namu in chat instead, when its chat client is a gori admin.
export function chatRequest({ name, fingerprint, callers }) {
  return `Register the gori agent ${name} with fingerprint ${fingerprint}. Only ${callers.join(', ')} may reach it, and it may not call, send to or publish to anyone.`;
}
