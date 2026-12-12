#!/usr/bin/env node
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TreeOfKnowledge } from '../tok.js';
import { config } from './config.js';
import { ensureDir, removeFile } from './fsutil.js';
import { Auth, AuthError, COOKIE_NAME } from './auth.js';
import { loadTls } from './tls.js';

// A read-only web viewer for the Tree of Knowledge, behind the same TOTP login
// as ../watcher. Nothing here writes to the tree.

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/graph.js': ['graph.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
};
const MAX_BODY = 64 * 1024;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
// How many children and relations an entity's page shows.
const NEIGHBOR_LIMIT = 100;
const KEY_RE = /^[A-Za-z0-9_-]{1,128}$/;
const TYPE_RE = /^[a-z][a-z0-9_]{0,63}$/;
// Keys look like UUIDs, apart from the root memory's.
const MENTION_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\broot_memory\b/g;
const MAX_MENTIONS = 200;

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; " +
    "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  const payload = isJson ? JSON.stringify(body) : body;
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Cache-Control': 'no-store',
    ...(isJson ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
    ...headers,
  });
  res.end(payload);
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function sessionCookie(token, maxAgeSec) {
  return `${COOKIE_NAME}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSec}`;
}

async function readBody(req) {
  // Requiring a JSON content type means a cross-site <form> can't reach the API
  // without a CORS preflight, which we never grant (CSRF defense with SameSite=Strict).
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
    throw new HttpError(415, 'Expected application/json');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'Request body too large');
    chunks.push(chunk);
  }
  try {
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
}

function checkOrigin(req) {
  const origin = req.headers.origin;
  if (origin && origin !== `https://${req.headers.host}`) throw new HttpError(403, 'Cross-origin request refused');
}

function clientMeta(req) {
  return { ip: req.socket.remoteAddress, userAgent: req.headers['user-agent'] };
}

// ---------- reading the tree ----------

function pageArgs(url) {
  const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : DEFAULT_LIMIT;
  const skip = url.searchParams.has('skip') ? Number(url.searchParams.get('skip')) : 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new HttpError(400, `limit must be 1 to ${MAX_LIMIT}`);
  if (!Number.isInteger(skip) || skip < 0) throw new HttpError(400, 'Bad skip');
  return { limit, skip };
}

function typeArg(url) {
  const type = url.searchParams.get('type') || undefined;
  if (type !== undefined && !TYPE_RE.test(type)) throw new HttpError(400, 'Bad type');
  return type;
}

function keyArg(key) {
  if (!KEY_RE.test(key)) throw new HttpError(404, 'Not found');
  return key;
}

function page(results, { limit, skip }) {
  return { results, nextSkip: results.length === limit ? skip + limit : null };
}

// What lists and neighbor views show of an entity or relation.
const briefEntity = ({ type, key, summary, version, parent, updatedAt }) => ({ type, key, summary, version, parent, updatedAt });
const briefRelation = ({ type, key, summary, version, from, to, updatedAt }) => ({ type, key, summary, version, from, to, updatedAt });

// The entities at both ends of each relation, by key, so a table can show their summaries.
async function endsOf(tree, relations) {
  const keys = [...new Set(relations.flatMap((r) => [r.from, r.to]))];
  const entities = await tree.entities.getMany(keys, { withContent: false });
  return Object.fromEntries(entities.map((e) => [e.key, briefEntity(e)]));
}

// Entities whose keys appear in this content, such as the keys in the table of
// contents, or a task run's task. These aren't relations, but they connect things.
async function mentionsIn(tree, key, content) {
  const found = new Set(JSON.stringify(content ?? null).match(MENTION_RE) ?? []);
  found.delete(key);
  const keys = [...found].slice(0, MAX_MENTIONS);
  return (await tree.entities.getMany(keys, { withContent: false })).map(briefEntity);
}

async function entityView(tree, key) {
  const entity = await tree.entities.get(key);
  if (!entity) throw new HttpError(404, `No entity ${key}`);
  const [ancestors, children, related, mentions] = await Promise.all([
    entity.getAncestors(),
    entity.getChildren({ limit: NEIGHBOR_LIMIT + 1 }),
    entity.getRelated({ limit: NEIGHBOR_LIMIT + 1 }),
    mentionsIn(tree, key, entity.content),
  ]);
  return {
    mentions,
    entity,
    ancestors: ancestors.map(briefEntity),
    children: children.slice(0, NEIGHBOR_LIMIT).map(briefEntity),
    moreChildren: children.length > NEIGHBOR_LIMIT,
    related: related.slice(0, NEIGHBOR_LIMIT).map(({ relation, entity: other }) => ({
      relation: briefRelation(relation),
      entity: other && briefEntity(other),
    })),
    moreRelated: related.length > NEIGHBOR_LIMIT,
  };
}

function createHandler({ auth, tree }) {
  const routes = [];
  const route = (method, pattern, handler, { public: isPublic = false } = {}) =>
    routes.push({ method, pattern, handler, isPublic });

  route('GET', /^\/api\/auth\/status$/, ({ authed }) => ({
    configured: auth.isConfigured(),
    authenticated: authed,
  }), { public: true });

  route('POST', /^\/api\/setup\/begin$/, async ({ body }) => auth.beginSetup(body.token), { public: true });

  route('POST', /^\/api\/setup\/confirm$/, ({ req, res, body }) => {
    const { token, maxAgeSec } = auth.confirmSetup(body.token, String(body.code ?? '').trim(), clientMeta(req));
    res.setHeader('Set-Cookie', sessionCookie(token, maxAgeSec));
    return { ok: true };
  }, { public: true });

  route('POST', /^\/api\/login$/, ({ req, res, body }) => {
    const { token, maxAgeSec } = auth.login(body.code, clientMeta(req));
    res.setHeader('Set-Cookie', sessionCookie(token, maxAgeSec));
    return { ok: true };
  }, { public: true });

  route('POST', /^\/api\/logout$/, ({ res, token }) => {
    auth.logout(token);
    res.setHeader('Set-Cookie', sessionCookie('', 0));
    return { ok: true };
  }, { public: true });

  route('GET', /^\/api\/types$/, () => tree.types.list());

  route('GET', /^\/api\/entities$/, async ({ url }) => {
    const args = pageArgs(url);
    // parent=<key> lists its children, and roots=1 lists entities with no parent.
    const parent = url.searchParams.get('roots') ? null : url.searchParams.get('parent') || undefined;
    const results = await tree.entities.find({
      type: typeArg(url),
      ...(parent !== undefined ? { parent: parent && keyArg(parent) } : {}),
      newestFirst: url.searchParams.get('order') === 'newest',
      withContent: true,
      ...args,
    });
    return page(results, args);
  });

  route('GET', /^\/api\/relations$/, async ({ url }) => {
    const args = pageArgs(url);
    const results = await tree.relations.find({ type: typeArg(url), withContent: true, ...args });
    return { ...page(results, args), ends: await endsOf(tree, results) };
  });

  route('GET', /^\/api\/search$/, async ({ url }) => {
    const text = (url.searchParams.get('q') ?? '').trim();
    if (!text) throw new HttpError(400, 'Enter something to search for');
    const kind = url.searchParams.get('kind') === 'relation' ? 'relation' : 'entity';
    const args = pageArgs(url);
    const records = kind === 'entity' ? tree.entities : tree.relations;
    const results = await records.search(text, { type: typeArg(url), withContent: true, ...args });
    return { ...page(results, args), ...(kind === 'relation' ? { ends: await endsOf(tree, results) } : {}) };
  });

  route('GET', /^\/api\/entities\/([^/]+)$/, ({ params: [key] }) => entityView(tree, keyArg(key)));

  route('GET', /^\/api\/relations\/([^/]+)$/, async ({ params: [key] }) => {
    const relation = await tree.relations.get(keyArg(key));
    if (!relation) throw new HttpError(404, `No relation ${key}`);
    return { relation, ends: await endsOf(tree, [relation]) };
  });

  route('GET', /^\/api\/(entity|relation)\/([^/]+)\/history$/, async ({ url, params: [kind, key] }) => {
    const args = pageArgs(url);
    const records = kind === 'entity' ? tree.entities : tree.relations;
    return page(await records.getHistory(keyArg(key), args), args);
  });

  return async (req, res) => {
    const url = new URL(req.url, 'https://localhost');
    try {
      if (req.method === 'GET' && STATIC[url.pathname]) {
        const [file, type] = STATIC[url.pathname];
        return send(res, 200, fs.readFileSync(path.join(PUBLIC_DIR, file)), { 'Content-Type': type });
      }
      if (!url.pathname.startsWith('/api/')) throw new HttpError(404, 'Not found');

      const match = routes.find((r) => r.method === req.method && r.pattern.test(url.pathname));
      if (!match) throw new HttpError(404, 'Not found');
      const params = match.pattern.exec(url.pathname).slice(1);

      const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
      const authed = auth.validateSession(token);
      if (!match.isPublic && !authed) throw new HttpError(401, 'Not logged in');

      let body = {};
      if (req.method !== 'GET') {
        checkOrigin(req);
        body = await readBody(req);
      }
      const result = await match.handler({ req, res, url, params, body, token, authed });
      send(res, 200, result);
    } catch (err) {
      if (err instanceof HttpError) return send(res, err.status, { error: err.message, ...err.extra });
      if (err instanceof AuthError) {
        const headers = err.retryAfterMs ? { 'Retry-After': String(Math.ceil(err.retryAfterMs / 1000)) } : {};
        return send(res, err.status, { error: err.message, retryAfterMs: err.retryAfterMs }, headers);
      }
      // The tree's own errors, such as a bad search, carry a code.
      if (err.code === 'NOT_FOUND') return send(res, 404, { error: err.message });
      if (typeof err.code === 'string') return send(res, 400, { error: err.message });
      console.error(`[http] ${req.method} ${url.pathname}:`, err);
      send(res, 500, { error: 'Internal error' });
    }
  };
}

function resetAuth() {
  removeFile(config.authFile);
  removeFile(config.sessionsFile);
  console.log('Authenticator and sessions removed. Restart the viewer to run first-time setup again.');
}

async function main() {
  if (process.argv[2] === 'reset-auth') return resetAuth();
  if (process.argv[2]) {
    console.error(`Unknown command: ${process.argv[2]}\nUsage: viewer [reset-auth]`);
    process.exit(2);
  }
  if (!config.mongoUri) {
    console.error('Set AGENT_MONGO_URI.');
    process.exit(1);
  }

  ensureDir(config.dataDir);
  const tls = loadTls();
  const auth = new Auth();
  const tree = await TreeOfKnowledge({ uri: config.mongoUri });

  const server = https.createServer({ cert: tls.cert, key: tls.key }, createHandler({ auth, tree }));
  server.headersTimeout = 20_000;
  server.requestTimeout = 60_000;
  server.listen(config.port, config.host, () => {
    const shownHost = config.host === '0.0.0.0' || config.host === '::' ? 'localhost' : config.host;
    const base = `https://${shownHost}:${config.port}`;
    console.log(`[viewer] listening on ${config.host}:${config.port}, data in ${config.dataDir}`);
    if (tls.selfSigned) console.log(`[viewer] self-signed certificate SHA-256 fingerprint:\n         ${tls.fingerprint}`);
    if (auth.setupToken) {
      console.log(`\n[viewer] First-time setup: open this URL to enroll your authenticator:\n\n    ${base}/#setup=${auth.setupToken}\n`);
    } else {
      console.log(`[viewer] open ${base}`);
    }
  });

  const shutdown = async (sig) => {
    console.log(`[viewer] ${sig} received, exiting`);
    server.close();
    await tree.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main();
