import fs from 'node:fs';
import { parseEnv } from 'node:util';

// Writing the env files `namu setup` manages. Variables it doesn't manage are
// kept as they were, at the end.

function quote(value) {
  const text = String(value);
  if (/^[\w@%+=:,./~-]*$/.test(text)) return text;
  // Node's env parser has no escapes, so use a quote the value doesn't contain.
  const mark = ["'", '"', '`'].find((q) => !text.includes(q));
  if (!mark || /[\r\n]/.test(text)) throw new Error('A value with every kind of quote, or a line break, can\'t go in an env file');
  return `${mark}${text}${mark}`;
}

// sections: [{ title, vars: { KEY: value } }], where an undefined, null or ''
// value leaves the variable out. extra: other variables to keep.
export function renderEnv({ header, sections, extra = {} }) {
  const lines = header.map((line) => `# ${line}`);
  const written = new Set();
  for (const { title, vars } of sections) {
    const set = Object.entries(vars).filter(([, value]) => value !== undefined && value !== null && value !== '');
    if (set.length === 0) continue;
    lines.push('', `# ${title}`);
    for (const [key, value] of set) {
      lines.push(`${key}=${quote(value)}`);
      written.add(key);
    }
  }
  const kept = Object.entries(extra).filter(([key]) => !written.has(key));
  if (kept.length > 0) {
    lines.push('', '# Your other settings');
    for (const [key, value] of kept) lines.push(`${key}=${quote(value)}`);
  }
  const text = `${lines.join('\n')}\n`;
  // What's written must read back the same.
  const back = parseEnv(text);
  for (const { vars } of sections) {
    for (const [key, value] of Object.entries(vars)) {
      if (written.has(key) && back[key] !== String(value)) throw new Error(`${key} can't be written to an env file as it is`);
    }
  }
  return text;
}

// Replaces `file`, readable only by its owner, keeping the old one as <file>.bak.
export function writeEnvFile(file, text) {
  if (fs.existsSync(file)) {
    fs.copyFileSync(file, `${file}.bak`);
    fs.chmodSync(`${file}.bak`, 0o600);
  }
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, text, { mode: 0o600 });
  fs.chmodSync(temporary, 0o600);
  fs.renameSync(temporary, file);
}
