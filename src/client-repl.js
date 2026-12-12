import { randomUUID } from 'node:crypto';
import readline from 'node:readline';
import { AgentSession, closeTree, createDispatcher } from './agent.js';

// Terminal client. Commands: /new starts a fresh conversation, /exit quits.
// Ctrl+C stops the current reply, or quits when the agent is idle.
//
// With AGENT_GORI_* set (see namutgaji-dispatch.js), plus AGENT_GORI_REPL_CERT
// and AGENT_GORI_REPL_KEY, the agent can give jobs to Namutgajis. Their reports
// run as turns of their own, after whatever you've typed.

// Reports go to whichever conversation is current, since there's only one.
const dispatcher = await createDispatcher('repl', (_session, text) => {
  enqueue(async () => {
    console.log(`\n[a Namutgaji job ended]`);
    await runTurn(text, { fromReport: true });
    rl.prompt();
  });
});
const newSession = () => new AgentSession({ client: 'repl', id: randomUUID(), dispatcher });

let session = newSession();
let inTurn = false;
let queue = Promise.resolve();

// Runs turns one at a time, in the order they were asked for.
function enqueue(job) {
  queue = queue.then(job).catch(console.error);
  return queue;
}

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  prompt: 'you> ',
});

rl.on('SIGINT', () => {
  if (inTurn) session.interrupt().catch(console.error);
  else rl.close();
});

async function runTurn(text, options) {
  inTurn = true;
  try {
    for await (const event of session.send(text, options)) {
      if (event.type === 'delta') {
        process.stdout.write(event.text);
      } else if (event.type === 'tool') {
        console.log(`\n[tool: ${event.name}]`);
      } else if (event.type === 'retry') {
        console.error(`[retry ${event.attempt} in ${Math.round(event.delayMs / 1000)}s: ${event.error}]`);
      } else if (event.type === 'result' && event.error) {
        console.error(`\n[error: ${event.error}]`);
      }
    }
  } catch (err) {
    console.error(`\n[session lost, starting a new one: ${err.message}]`);
    session.close();
    session = newSession();
  } finally {
    inTurn = false;
  }
  process.stdout.write('\n');
}

dispatcher?.start('Namu');
console.log('Namu is ready. /new starts over, /exit quits.');
rl.prompt();

for await (const line of rl) {
  const text = line.trim();
  if (text === '/exit') break;

  await enqueue(async () => {
    if (text === '/new') {
      session.close();
      session = newSession();
      console.log('Started a new conversation.');
    } else if (text) {
      await runTurn(text);
    }
  });
  rl.prompt();
}

rl.close();
await dispatcher?.close();
await queue;
session.close();
await closeTree();
