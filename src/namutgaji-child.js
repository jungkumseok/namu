import { loadCatalog } from './namutgaji-catalog.js';
import { Namutgaji } from './namutgaji.js';

// Runs one Namutgaji the manager defined. The manager starts it with fork(),
// passing the definition in NAMUTGAJI_DEFINITION and the rest of the settings
// in the environment, including the manager's NAMUTGAJI_CATALOG. It tells the manager { type: 'ready' } once connected, and
// { type: 'connect_error', code, message } each time gori refuses it or can't be
// reached, while it keeps trying: once an unregistered Namutgaji is registered,
// it connects within 30 seconds.

const definition = JSON.parse(process.env.NAMUTGAJI_DEFINITION);
const tell = (message) => process.send?.(message);

let namutgaji;
let stopping = false;
try {
  const catalog = await loadCatalog();
  namutgaji = new Namutgaji({
    name: definition.name,
    description: definition.description,
    instructions: definition.instructions,
    ...catalog.resolve(definition.tools),
  });
  await namutgaji.start({ onConnectError: (err) => tell({ type: 'connect_error', code: err.code, message: err.message }) });
} catch (err) {
  tell({ type: 'failed', code: err.code, message: err.message });
  process.exit(1);
}
namutgaji.gori.on('connect', () => tell({ type: 'ready' }));
// Superseded or revoked: gori won't take this client back, so stop.
namutgaji.gori.once('close', ({ reason }) => {
  if (stopping) return;
  tell({ type: 'failed', code: 'GORI_CLOSED', message: `gori closed the connection for good: ${reason ?? 'no reason given'}` });
  shutdown(1);
});

async function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  await namutgaji.stop().catch((err) => console.error(err));
  process.exit(code);
}

process.once('SIGTERM', () => shutdown());
process.once('SIGINT', () => shutdown());
// The manager went away: don't run on without it.
process.once('disconnect', () => shutdown());
