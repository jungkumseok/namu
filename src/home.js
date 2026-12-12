import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';

// Where a Namu keeps its settings and data: NAMU_HOME, or ~/.namu. It holds
//   .env             Namu's settings (the agent: chat clients, task loop, viewer)
//   namutgaji.env    a Namutgaji manager's settings
//   certs/           gori certificates that `namu setup` made
//   viewer-data/, namutgaji-data/
// The namu command runs everything from this folder, so relative paths in the
// env files are relative to it.

export const AGENT_ENV = '.env';
export const MANAGER_ENV = 'namutgaji.env';

export function namuHome(env = process.env) {
  return path.resolve(env.NAMU_HOME || path.join(os.homedir(), '.namu'));
}

// An env file's variables, or {} if there's no such file.
export function readEnvFile(file) {
  return fs.existsSync(file) ? parseEnv(fs.readFileSync(file, 'utf8')) : {};
}

// Sets the variables of an env file in process.env, except those already set:
// the environment wins, as with node --env-file.
export function loadEnvFile(file, env = process.env) {
  for (const [key, value] of Object.entries(readEnvFile(file))) {
    if (env[key] === undefined) env[key] = value;
  }
}
