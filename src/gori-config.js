import fs from 'node:fs';
import gori from 'gori-server';

// PubsubClient options from env variables that share a prefix, such as
// "AGENT_GORI_": <prefix>URL, <prefix>CA (the server's certificate) or
// <prefix>SERVER_FINGERPRINT, and optionally <prefix>NETWORK. The client's own
// certificate and key are the files named by the variables certVar and keyVar.
// Returns null when <prefix>URL isn't set, and throws if anything else is missing.
export function readGoriOptions(env, prefix, certVar, keyVar) {
  const url = env[`${prefix}URL`];
  if (!url) return null;
  const missing = [certVar, keyVar].filter((name) => !env[name]);
  const ca = env[`${prefix}CA`];
  const serverFingerprint = env[`${prefix}SERVER_FINGERPRINT`];
  if (!ca && !serverFingerprint) missing.push(`${prefix}CA or ${prefix}SERVER_FINGERPRINT`);
  if (missing.length > 0) throw new Error(`${prefix}URL is set, so also set ${missing.join(', ')}`);

  const cert = fs.readFileSync(env[certVar]);
  return {
    url,
    cert,
    key: fs.readFileSync(env[keyVar]),
    ...(ca ? { ca: fs.readFileSync(ca) } : { serverFingerprint }),
    ...(env[`${prefix}NETWORK`] ? { network: env[`${prefix}NETWORK`] } : {}),
    // Not a client option: what an administrator needs to register this certificate.
    fingerprint: gori.fingerprintFromPem(cert),
  };
}

// Connects, and if the first attempt fails, keeps trying every `retryMs` until it
// works or the client is closed, calling onError(err) after each failure. gori
// reconnects by itself only after a first connection, and a process shouldn't
// fail to start because gori is down or its certificate isn't registered yet.
export function connectInBackground(client, { label, fingerprint, retryMs = 30_000, onError = () => {} }) {
  let stopped = false;
  let timer = null;
  let reported = null;
  const attempt = () => {
    client.connect().then(
      () => console.log(`${label}: connected to gori as ${client.name} in network ${client.network}`),
      (err) => {
        if (stopped) return;
        const message = err.code === 'UNREGISTERED'
          ? `this certificate isn't registered on the gori server. Its fingerprint is ${fingerprint}`
          : `${err.code ?? 'error'}: ${err.message}`;
        // Say it once, not every 30 seconds.
        if (message !== reported) console.error(`${label}: can't connect to gori, retrying every ${retryMs / 1000}s: ${message}`);
        reported = message;
        onError(err);
        timer = setTimeout(attempt, retryMs);
      },
    );
  };
  attempt();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
