import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { emailTool } from './mcp.js';
import * as sdk from './sdk.js';
import { WEB_TOOLS } from './session.js';

// The tools the Namutgaji manager can give the Namutgajis it defines, by name.
// The manager has all of them itself. Each entry has a description and any of:
//   tools          SDK tools made with tool(), or factories (see namutgaji.js)
//   builtinTools   Claude Code built-in tools
// Definitions only pick from the catalog, so a Namutgaji can never get a tool
// that isn't written down in code: these built-in entries, merged with the
// entries of the module NAMUTGAJI_CATALOG names (see loadCatalog).
const BUILT_IN = {
  web: {
    description: 'Search the web and fetch pages.',
    builtinTools: WEB_TOOLS,
  },
  email: {
    description: 'Email the owner of this agent, at the address set on the manager\'s host.',
    tools: [emailTool],
  },
};

const ENTRY_NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

function catalogError(message) {
  return Object.assign(new Error(`NAMUTGAJI_CATALOG: ${message}`), { code: 'BAD_CATALOG' });
}

function checkEntry(name, entry) {
  if (!ENTRY_NAME_PATTERN.test(name)) throw catalogError(`"${name}" isn't a valid entry name: use lowercase letters, digits and single hyphens`);
  if (!entry || typeof entry !== 'object') throw catalogError(`"${name}" must be an object`);
  if (typeof entry.description !== 'string' || !entry.description.trim()) throw catalogError(`"${name}" needs a description`);
  for (const key of Object.keys(entry)) {
    if (!['description', 'tools', 'builtinTools'].includes(key)) throw catalogError(`"${name}" has an unknown field "${key}"`);
  }
  if (entry.tools !== undefined && !Array.isArray(entry.tools)) throw catalogError(`"${name}".tools must be an array`);
  if (entry.builtinTools !== undefined && (!Array.isArray(entry.builtinTools) || !entry.builtinTools.every((t) => typeof t === 'string'))) {
    throw catalogError(`"${name}".builtinTools must be an array of tool names`);
  }
  for (const t of entry.tools ?? []) {
    if (typeof t !== 'function' && typeof t?.name !== 'string') {
      throw catalogError(`"${name}".tools holds something that is neither a tool made with tool() nor a factory`);
    }
  }
  if (!entry.tools?.length && !entry.builtinTools?.length) throw catalogError(`"${name}" has no tools`);
}

// The built-in entries merged with those of the module at env.NAMUTGAJI_CATALOG,
// whose default export is an object of entries, or a function that returns one
// when called with sdk.js (tool, z, textResult, sendEmail). An entry with a built-in's name
// replaces it. Returns { path, names, entries, replaced, resolve(names) }.
export async function loadCatalog(env = process.env) {
  const entries = { ...BUILT_IN };
  const replaced = [];
  let file = null;
  if (env.NAMUTGAJI_CATALOG) {
    file = path.resolve(env.NAMUTGAJI_CATALOG);
    const module = await import(pathToFileURL(file).href);
    const extra = typeof module.default === 'function' ? await module.default(sdk) : module.default;
    if (!extra || typeof extra !== 'object' || Array.isArray(extra)) {
      throw catalogError(`${file} must have a default export that is an object of catalog entries, or a function returning one`);
    }
    for (const [name, entry] of Object.entries(extra)) {
      checkEntry(name, entry);
      if (Object.hasOwn(BUILT_IN, name)) replaced.push(name);
      entries[name] = entry;
    }
  }

  // The manager has every entry, so a tool name may appear only once. Factories
  // can't be checked until a job builds them.
  const owners = new Map();
  for (const [name, entry] of Object.entries(entries)) {
    for (const t of entry.tools ?? []) {
      if (typeof t === 'function') continue;
      if (owners.has(t.name)) throw catalogError(`the tool "${t.name}" is in both "${owners.get(t.name)}" and "${name}"`);
      owners.set(t.name, name);
    }
  }

  const names = Object.keys(entries);
  return {
    path: file,
    names,
    entries,
    replaced,
    // The tools and built-ins for a list of entry names.
    resolve(chosen) {
      const unknown = chosen.filter((name) => !Object.hasOwn(entries, name));
      if (unknown.length > 0) {
        throw Object.assign(new Error(`Not in the tool catalog: ${unknown.join(', ')}. Catalog: ${names.join(', ')}`), {
          code: 'UNKNOWN_TOOL',
        });
      }
      const picked = chosen.map((name) => entries[name]);
      return {
        tools: picked.flatMap((entry) => entry.tools ?? []),
        builtinTools: [...new Set(picked.flatMap((entry) => entry.builtinTools ?? []))],
      };
    },
  };
}
