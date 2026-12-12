import path from 'node:path';
import { defaultDbName } from './namutgaji.js';

// What a Namutgaji manager stores about the Namutgajis it made, shared by the
// manager and by moving one Namutgaji to another manager (namutgaji-move.js).

export const DEFINITION_TYPE = 'namutgaji_definition';
// For child names and the prefix. With the "." between them, a full name fits
// gori's 64 characters.
export const CHILD_NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const MAX_CHILD_NAME = 48;
export const MAX_PREFIX = 15;
export const CERT_DAYS = 3650;

// The definition type, whose tools can only be names from this catalog.
export const definitionTypes = (catalogNames) => [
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

// A manager's settings, from its env (namutgaji.env), with paths resolved
// against `home`, where the manager runs.
export function managerSettings(env, home = process.cwd()) {
  const prefix = env.NAMUTGAJI_CHILD_PREFIX ?? '';
  const name = env.NAMUTGAJI_NAME || `${prefix}.manager`;
  return {
    prefix,
    name,
    dbName: env.NAMUTGAJI_MONGO_DB || defaultDbName(name),
    dataDir: path.resolve(home, env.NAMUTGAJI_MANAGER_DATA || 'namutgaji-data'),
    callers: (env.NAMUTGAJI_CALLERS ?? '').split(',').map((caller) => caller.trim()).filter(Boolean),
  };
}

export const validPrefix = (prefix) => CHILD_NAME_PATTERN.test(prefix) && prefix.length <= MAX_PREFIX;

// A name as given ("haiku-poet", or a full "pi.haiku-poet", which may have
// another manager's prefix if it was moved here) as the full gori name.
export const fullName = (prefix, name) => (name.includes('.') ? name : `${prefix}.${name}`);

// Where a child's certificate and key go: <prefix>.pem and <prefix>-key.pem.
export const certPrefix = (dataDir, name) => path.join(dataDir, name, name);
