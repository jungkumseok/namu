import crypto from 'node:crypto';
import os from 'node:os';
import QRCode from 'qrcode';
import { config } from './config.js';
import { readJson, writeJson } from './fsutil.js';
import * as totp from './totp.js';

// The same TOTP login as ../watcher, with its own secret and sessions. The
// cookie name differs from the watcher's, since browsers share cookies across
// ports on one host.
export const COOKIE_NAME = 'namu_viewer_session';
const ISSUER = 'Namu viewer';

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/**
 * Single global brute-force limiter. There is one user and one secret, so a
 * per-IP limit adds little; instead every consecutive failure (from anywhere)
 * grows a lockout window: 4th failure 1s, then 2s, 4s ... capped at 1 hour.
 */
class Throttle {
  constructor() {
    this.failures = 0;
    this.lockedUntil = 0;
  }
  retryAfterMs() {
    return Math.max(0, this.lockedUntil - Date.now());
  }
  fail() {
    this.failures++;
    if (this.failures > 3) {
      this.lockedUntil = Date.now() + Math.min(1000 * 2 ** (this.failures - 4), 3600_000);
    }
  }
  succeed() {
    this.failures = 0;
    this.lockedUntil = 0;
  }
}

export class AuthError extends Error {
  constructor(message, { status = 401, retryAfterMs = 0 } = {}) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export class Auth {
  constructor() {
    this.throttle = new Throttle();
    this.state = readJson(config.authFile, null); // { secret, lastCounter, createdAt }
    this.sessions = new Map(Object.entries(readJson(config.sessionsFile, {}) ?? {}));
    this.pendingSecret = null;
    // Until an authenticator is enrolled, setup requires this token (printed to the
    // console), so whoever first reaches the port can't claim the instance.
    this.setupToken = this.isConfigured() ? null : crypto.randomBytes(16).toString('hex');
    this._pruneSessions();
  }

  isConfigured() {
    return Boolean(this.state?.secret);
  }

  _checkThrottle() {
    const wait = this.throttle.retryAfterMs();
    if (wait > 0) throw new AuthError('Too many failed attempts. Try again later.', { status: 429, retryAfterMs: wait });
  }

  _checkSetupToken(token) {
    if (this.isConfigured()) throw new AuthError('Already configured', { status: 409 });
    this._checkThrottle();
    if (!token || !safeEqual(token, this.setupToken)) {
      this.throttle.fail();
      throw new AuthError('Invalid setup token', { status: 403 });
    }
  }

  async beginSetup(token) {
    this._checkSetupToken(token);
    // Reuse the pending secret so reloading the page doesn't invalidate an already-scanned QR code.
    this.pendingSecret ??= totp.generateSecret();
    const uri = totp.otpauthUri(this.pendingSecret, { issuer: ISSUER, account: os.hostname() });
    const qrSvg = await QRCode.toString(uri, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    return { secret: this.pendingSecret, uri, qrSvg };
  }

  confirmSetup(token, code, meta) {
    this._checkSetupToken(token);
    if (!this.pendingSecret) throw new AuthError('Setup not started', { status: 400 });
    const counter = totp.verify(this.pendingSecret, code);
    if (counter === null) {
      this.throttle.fail();
      throw new AuthError('Code did not match. Check the time on your phone and try again.');
    }
    this.throttle.succeed();
    this.state = { secret: this.pendingSecret, lastCounter: counter, createdAt: new Date().toISOString() };
    writeJson(config.authFile, this.state);
    this.pendingSecret = null;
    this.setupToken = null;
    return this._createSession(meta);
  }

  login(code, meta) {
    if (!this.isConfigured()) throw new AuthError('Not configured', { status: 409 });
    this._checkThrottle();
    const counter = totp.verify(this.state.secret, String(code ?? '').trim(), { lastCounter: this.state.lastCounter });
    if (counter === null) {
      this.throttle.fail();
      throw new AuthError('Invalid code', { retryAfterMs: this.throttle.retryAfterMs() });
    }
    this.throttle.succeed();
    this.state.lastCounter = counter;
    writeJson(config.authFile, this.state);
    return this._createSession(meta);
  }

  _createSession({ ip, userAgent }) {
    const token = crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    this.sessions.set(sha256(token), {
      createdAt: now,
      expiresAt: now + config.sessionTtlMs,
      ip,
      userAgent: String(userAgent ?? '').slice(0, 200),
    });
    this._saveSessions();
    return { token, maxAgeSec: Math.floor(config.sessionTtlMs / 1000) };
  }

  /** Only the hash of a session token is stored, so a leaked sessions.json can't be replayed. */
  validateSession(token) {
    if (!token || !this.isConfigured()) return false;
    const s = this.sessions.get(sha256(token));
    if (!s) return false;
    if (s.expiresAt < Date.now()) {
      this.sessions.delete(sha256(token));
      this._saveSessions();
      return false;
    }
    return true;
  }

  logout(token) {
    if (token && this.sessions.delete(sha256(token))) this._saveSessions();
  }

  _pruneSessions() {
    const now = Date.now();
    let changed = false;
    for (const [k, s] of this.sessions) {
      if (s.expiresAt < now) {
        this.sessions.delete(k);
        changed = true;
      }
    }
    if (changed) this._saveSessions();
  }

  _saveSessions() {
    writeJson(config.sessionsFile, Object.fromEntries(this.sessions));
  }
}
