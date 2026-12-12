// What a NAMUTGAJI_CATALOG module needs to write tools, from Namu's own packages.
// A catalog's default export can be a function, which loadCatalog() calls with
// this module, so it needs no imports at all:
//   export default ({ tool, z, textResult, sendEmail }) => ({ 'my-entry': { ... } });
// Or, where the catalog can resolve this package by name:
//   import { tool, z, textResult } from 'namu-agent/sdk';
// Either way its schemas use the same zod as Namu's.
export { tool } from '@anthropic-ai/claude-agent-sdk';
export { z } from 'zod';
export { sendEmail } from './email.js';

// A tool result holding `value` as JSON.
export function textResult(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] };
}
