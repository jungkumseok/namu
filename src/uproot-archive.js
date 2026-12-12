import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import zlib from 'node:zlib';

// The file uproot.js writes and replant.js reads: everything a Namu needs
// besides its code, encrypted with a passphrase, because it holds tokens,
// passwords and private keys. The layout is
//   "NAMUROOT" | header length (4 bytes, big-endian) | header (JSON) | ciphertext
// where the ciphertext is the gzipped payload (JSON) under AES-256-GCM, with a
// key from scrypt(passphrase) and the header as additional authenticated data,
// so changing the header breaks decryption too.

const MAGIC = Buffer.from('NAMUROOT');
const FORMAT_VERSION = 2;
// One Namutgaji moved on its own (namu uproot --namutgaji) is format 2, so an older
// Namu, which would read it as a whole Namu, refuses it instead.
export const NAMUTGAJI_FORMAT = 2;
const SCRYPT = { N: 2 ** 17, r: 8, p: 1 };
export const MIN_PASSPHRASE = 12;

// The env files uproot looks for, and the directories they name, with their defaults.
export const ENV_FILES = ['.env', 'namutgaji.env'];
export const DATA_DIRS = { AGENT_VIEWER_DATA: 'viewer-data', NAMUTGAJI_MANAGER_DATA: 'namutgaji-data' };
// Env variables naming a certificate, key or CA file to take along.
export const FILE_VAR = /_(CERT|KEY|CA)$/;

function deriveKey(passphrase, salt, { N, r, p }) {
  return crypto.scryptSync(passphrase, salt, 32, { N, r, p, maxmem: 256 * 1024 * 1024 });
}

export function writeArchive(file, payload, passphrase, { version = payload.kind === 'namutgaji' ? NAMUTGAJI_FORMAT : 1 } = {}) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const header = Buffer.from(
    JSON.stringify({
      format: 'namu-uproot',
      version,
      createdAt: payload.createdAt,
      kdf: { name: 'scrypt', ...SCRYPT, salt: salt.toString('base64') },
      cipher: { name: 'aes-256-gcm', iv: iv.toString('base64') },
    }),
  );
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(passphrase, salt, SCRYPT), iv);
  cipher.setAAD(header);
  const body = Buffer.concat([cipher.update(zlib.gzipSync(Buffer.from(JSON.stringify(payload)))), cipher.final(), cipher.getAuthTag()]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(header.length);
  fs.writeFileSync(file, Buffer.concat([MAGIC, length, header, body]), { mode: 0o600 });
}

export function readHeader(file) {
  const data = fs.readFileSync(file);
  if (!data.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error(`${file} isn't an uproot file`);
  const length = data.readUInt32BE(MAGIC.length);
  const start = MAGIC.length + 4;
  const raw = data.subarray(start, start + length);
  const header = JSON.parse(raw);
  if (header.version > FORMAT_VERSION) throw new Error(`${file} was made by a newer Namu (format ${header.version})`);
  return { header, raw, body: data.subarray(start + length) };
}

export function readArchive(file, passphrase) {
  const { header, raw, body } = readHeader(file);
  const { N, r, p, salt } = header.kdf;
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(passphrase, Buffer.from(salt, 'base64'), { N, r, p }), Buffer.from(header.cipher.iv, 'base64'));
  decipher.setAAD(raw);
  decipher.setAuthTag(body.subarray(body.length - 16));
  let plain;
  try {
    plain = Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]);
  } catch {
    throw new Error('Wrong passphrase, or the file is damaged');
  }
  return JSON.parse(zlib.gunzipSync(plain));
}

export function readEnvFile(file) {
  return parseEnv(fs.readFileSync(file, 'utf8'));
}

// Sets `key` to `value` in env file text, keeping every other line as it was.
export function setEnvValue(text, key, value) {
  const line = `${key}=${/[\s#"'$]/.test(value) ? JSON.stringify(value) : value}`;
  const pattern = new RegExp(`^\\s*(export\\s+)?${key}\\s*=.*$`, 'm');
  return pattern.test(text) ? text.replace(pattern, line) : `${text.replace(/\n?$/, '\n')}${line}\n`;
}

// Asks twice for a passphrase to encrypt an archive with, and checks it's long
// enough. Exits with a message if not.
export async function askNewPassphrase() {
  const passphrase = await askPassphrase('Passphrase to encrypt it with: ');
  if (passphrase.length < MIN_PASSPHRASE) {
    console.error(`Use a passphrase of at least ${MIN_PASSPHRASE} characters: the file holds tokens, passwords and keys.`);
    process.exit(1);
  }
  if (!process.env.NAMU_UPROOT_PASSPHRASE && (await askPassphrase('Again: ')) !== passphrase) {
    console.error('The passphrases differ');
    process.exit(1);
  }
  return passphrase;
}

// Asks for a passphrase on the terminal without showing it, or takes it from
// NAMU_UPROOT_PASSPHRASE.
export async function askPassphrase(prompt) {
  if (process.env.NAMU_UPROOT_PASSPHRASE) return process.env.NAMU_UPROOT_PASSPHRASE;
  if (!process.stdin.isTTY) throw new Error('Run this in a terminal, or set NAMU_UPROOT_PASSPHRASE');
  process.stdout.write(prompt);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding('utf8');
  return new Promise((resolve, reject) => {
    let value = '';
    const onData = (chunk) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') {
          done();
          return resolve(value);
        }
        if (char === '\u0003') {
          done();
          return reject(new Error('Cancelled'));
        }
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else value += char;
      }
    };
    const done = () => {
      process.stdin.off('data', onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write('\n');
    };
    process.stdin.on('data', onData);
  });
}

// Every file under `dir`, as [path relative to dir, absolute path].
export function walk(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full, base);
    return entry.isFile() ? [[path.relative(base, full), full]] : [];
  });
}
