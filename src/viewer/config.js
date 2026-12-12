import path from 'node:path';

// All runtime configuration comes from environment variables, like the rest of
// the agent, so `namu start viewer` picks it up from .env.
const dataDir = path.resolve(process.env.AGENT_VIEWER_DATA || path.join(process.cwd(), 'viewer-data'));

export const config = {
  mongoUri: process.env.AGENT_MONGO_URI,
  // This machine only, unless AGENT_VIEWER_HOST says otherwise (0.0.0.0 for every network).
  host: process.env.AGENT_VIEWER_HOST || '127.0.0.1',
  port: Number(process.env.AGENT_VIEWER_PORT || 8444),
  dataDir,
  tlsDir: path.join(dataDir, 'tls'),
  authFile: path.join(dataDir, 'auth.json'),
  sessionsFile: path.join(dataDir, 'sessions.json'),
  // Provide your own certificate, or a self-signed one is generated into tlsDir.
  tlsCert: process.env.AGENT_VIEWER_TLS_CERT || null,
  tlsKey: process.env.AGENT_VIEWER_TLS_KEY || null,
  sessionTtlMs: Number(process.env.AGENT_VIEWER_SESSION_DAYS || 30) * 24 * 3600 * 1000,
};
