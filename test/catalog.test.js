// The tool catalog: the built-in entries, a user's module in either form, and the checks.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadCatalog } from '../src/namutgaji-catalog.js';
import { tempDir } from './helpers.js';

const dir = tempDir('catalog');
const write = (name, text) => {
  fs.writeFileSync(`${dir}/${name}`, text);
  return `${dir}/${name}`;
};

let catalog = await loadCatalog({});
assert.deepEqual(catalog.names, ['web', 'email']);
assert.deepEqual(catalog.resolve(['web']).builtinTools, ['WebSearch', 'WebFetch']);
await assert.rejects(async () => catalog.resolve(['nope']), { code: 'UNKNOWN_TOOL' });

// A function gets the SDK, so a catalog anywhere needs no imports.
const factory = write('factory.mjs', `
export default ({ tool, z, textResult, sendEmail }) => {
  if (typeof sendEmail !== 'function') throw new Error('no sendEmail');
  return {
    dice: {
      description: 'Roll dice.',
      tools: [tool('roll', 'Roll a die', { sides: z.number() }, async ({ sides }) => textResult({ rolled: sides }))],
    },
    web: { description: 'Replaced web.', builtinTools: ['WebFetch'] },
  };
};`);
catalog = await loadCatalog({ NAMUTGAJI_CATALOG: factory });
assert.deepEqual(catalog.names, ['web', 'email', 'dice']);
assert.deepEqual(catalog.replaced, ['web']);
const [roll] = catalog.resolve(['dice']).tools;
assert.equal(roll.name, 'roll');
assert.deepEqual(JSON.parse((await roll.handler({ sides: 6 })).content[0].text), { rolled: 6 });

// The object form, as before.
const object = write('object.mjs', `import { tool, z } from ${JSON.stringify(new URL('../src/sdk.js', import.meta.url).href)};
export default { coin: { description: 'Flip.', tools: [tool('flip', 'Flip a coin', {}, async () => ({ content: [] }))] } };`);
assert.deepEqual((await loadCatalog({ NAMUTGAJI_CATALOG: object })).names, ['web', 'email', 'coin']);

for (const [text, pattern] of [
  ['export default [];', /must have a default export that is an object/],
  ['export default { "Bad Name": { description: "x", builtinTools: ["WebFetch"] } };', /isn't a valid entry name/],
  ['export default { a: { builtinTools: ["WebFetch"] } };', /needs a description/],
  ['export default { a: { description: "x" } };', /has no tools/],
  ['export default ({ tool }) => { const t = tool("same", "d", {}, async () => ({ content: [] })); return { a: { description: "x", tools: [t] }, b: { description: "y", tools: [t] } }; };', /"same" is in both "a" and "b"/],
]) {
  await assert.rejects(loadCatalog({ NAMUTGAJI_CATALOG: write(`bad${Math.random()}.mjs`, text) }), { code: 'BAD_CATALOG', message: pattern });
}
console.log('ok    catalog: built-ins, a module as an object or a function of the SDK, and its checks');
