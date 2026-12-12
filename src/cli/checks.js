import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { promisify } from 'node:util';

// Checks that `namu setup` and `namu doctor` share. Each one returns or throws
// an Error with a message meant for the person running the command.

const run = promisify(execFile);
export const DEFAULT_MONGO_URI = 'mongodb://127.0.0.1:27017/?replicaSet=rs0';
const DOCKER_MONGO = { container: 'namu-mongo', volume: 'namu-mongo-data', image: 'mongo:8' };

// { setName } of a MongoDB server that is a replica set's primary, or throws.
export async function checkMongo(uri, timeoutMs = 5000) {
  const { MongoClient } = await import('mongodb');
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: timeoutMs, connectTimeoutMS: timeoutMs });
  try {
    await client.connect();
    const hello = await client.db('admin').command({ hello: 1 });
    if (!hello.setName) {
      throw new Error("it's reachable, but it isn't a replica set, which Namu needs for transactions");
    }
    return { setName: hello.setName };
  } finally {
    await client.close().catch(() => {});
  }
}

export async function hasCommand(command, args = ['--version']) {
  try {
    await run(command, args, { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

// The Docker commands that give Namu a single-node replica set on this machine,
// reachable only from it.
export function dockerMongoCommands({ port = 27017 } = {}) {
  const { container, volume, image } = DOCKER_MONGO;
  return [
    `docker run -d --name ${container} --restart unless-stopped -p 127.0.0.1:${port}:27017 -v ${volume}:/data/db ${image} --replSet rs0 --bind_ip_all`,
    `docker exec ${container} mongosh --quiet --eval 'rs.initiate({_id:"rs0",members:[{_id:0,host:"127.0.0.1:${port}"}]})'`,
  ];
}

// Starts (or restarts) the namu-mongo container and makes it a replica set.
// Returns the URI to use.
export async function startDockerMongo({ port = 27017, container = DOCKER_MONGO.container, volume = DOCKER_MONGO.volume, log = () => {} } = {}) {
  const { image } = DOCKER_MONGO;
  const exists = await run('docker', ['inspect', container]).then(() => true, () => false);
  if (exists) {
    log(`Starting the existing ${container} container`);
    await run('docker', ['start', container]);
  } else {
    log(`Starting MongoDB in a Docker container, ${container} (${image}; the first time, Docker downloads the image)`);
    await run(
      'docker',
      ['run', '-d', '--name', container, '--restart', 'unless-stopped', '-p', `127.0.0.1:${port}:27017`, '-v', `${volume}:/data/db`, image, '--replSet', 'rs0', '--bind_ip_all'],
      { timeout: 10 * 60_000 },
    );
  }
  const mongosh = (script) => run('docker', ['exec', container, 'mongosh', '--quiet', '--eval', script], { timeout: 30_000 });
  for (let i = 0; ; i++) {
    try {
      await mongosh('db.runCommand({ping:1}).ok');
      break;
    } catch (err) {
      if (i >= 60) throw new Error(`MongoDB in ${container} didn't come up: ${err.stderr || err.message}`);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  // Its member's address must work from this machine as well as inside the container.
  await mongosh(`try { rs.status() } catch (e) { rs.initiate({_id:"rs0",members:[{_id:0,host:"127.0.0.1:${port}"}]}) }`);
  const uri = `mongodb://127.0.0.1:${port}/?replicaSet=rs0`;
  for (let i = 0; ; i++) {
    try {
      await checkMongo(uri, 2000);
      return uri;
    } catch (err) {
      if (i >= 30) throw err;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

export function parseGoriUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return { problem: 'That isn\'t a URL. It looks like wss://gori.example.com:8443' };
  }
  if (url.protocol !== 'wss:') return { problem: 'gori URLs start with wss://, like wss://gori.example.com:8443' };
  return { url };
}

export function formatFingerprint(hex) {
  return hex.match(/../g).join(':').toUpperCase();
}

// The SHA-256 fingerprint (lowercase hex, as gori writes it) of the certificate
// the gori server at `url` presents. It only does a TLS handshake: no gori
// session starts, so it can't push off a running client with the same certificate.
export function fetchServerFingerprint(url, { cert, key, timeoutMs = 10_000 } = {}) {
  const { hostname, port } = new URL(url);
  const host = hostname.replace(/^\[|\]$/g, '');
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host,
      port: Number(port || 443),
      ...(net.isIP(host) ? {} : { servername: host }),
      rejectUnauthorized: false,
      ...(cert && key ? { cert, key } : {}),
    });
    socket.setTimeout(timeoutMs, () => {
      socket.destroy();
      reject(new Error(`no answer from ${host}:${port || 443} within ${timeoutMs / 1000}s`));
    });
    socket.once('secureConnect', () => {
      const peer = socket.getPeerX509Certificate();
      socket.destroy();
      if (!peer) reject(new Error('the server sent no certificate'));
      else resolve(crypto.createHash('sha256').update(peer.raw).digest('hex'));
    });
    socket.once('error', (err) => reject(new Error(`can't reach ${host}:${port || 443}: ${err.message}`)));
  });
}

async function telegram(token, method, params = {}) {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(((params.timeout ?? 0) + 15) * 1000),
  });
  const body = await response.json().catch(() => ({}));
  if (!body.ok) {
    const err = new Error(body.description || `Telegram answered ${response.status}`);
    err.status = body.error_code ?? response.status;
    throw err;
  }
  return body.result;
}

// The bot's username, or throws if Telegram doesn't accept the token.
export async function telegramBot(token) {
  const me = await telegram(token, 'getMe');
  return me.username;
}

// Waits for someone to message the bot privately, and returns who it was:
// { id, name, username }, or null after `seconds`. The message is marked as
// read, so the bot won't answer it when it starts.
export async function waitForTelegramUser(token, seconds = 120) {
  const deadline = Date.now() + seconds * 1000;
  let offset;
  while (Date.now() < deadline) {
    const timeout = Math.max(1, Math.min(30, Math.round((deadline - Date.now()) / 1000)));
    const updates = await telegram(token, 'getUpdates', { timeout, offset, allowed_updates: ['message'] });
    for (const update of updates) {
      offset = update.update_id + 1;
      const message = update.message;
      if (message?.chat?.type === 'private' && message.from && !message.from.is_bot) {
        await telegram(token, 'getUpdates', { offset, timeout: 0 });
        const { id, first_name: first, last_name: last, username } = message.from;
        return { id, name: [first, last].filter(Boolean).join(' '), username };
      }
    }
  }
  return null;
}

export function claudeLoginExists(home = os.homedir()) {
  return fs.existsSync(path.join(home, '.claude', '.credentials.json'));
}

// How Claude Code will sign in, from these settings.
export function claudeAuth(env) {
  if (env.CLAUDE_CODE_OAUTH_TOKEN) return 'a Claude subscription token (CLAUDE_CODE_OAUTH_TOKEN)';
  if (env.ANTHROPIC_API_KEY) return 'an Anthropic API key (ANTHROPIC_API_KEY)';
  if (claudeLoginExists()) return "this machine's Claude Code login (~/.claude)";
  return null;
}

// One tiny request to Claude, to see that signing in works. Returns the reply.
export async function pingClaude(env) {
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  const conversation = query({
    prompt: 'Reply with the single word OK.',
    options: {
      model: 'claude-haiku-5-5',
      tools: [],
      settingSources: [],
      persistSession: false,
      maxTurns: 1,
      env: { ...process.env, ...env },
    },
  });
  let reply = '';
  for await (const message of conversation) {
    if (message.type === 'assistant') {
      for (const block of message.message.content) if (block.type === 'text') reply += block.text;
    } else if (message.type === 'result' && message.is_error) {
      throw new Error(message.subtype === 'success' ? message.result : (message.errors ?? []).join('\n') || message.subtype);
    }
  }
  return reply.trim();
}
