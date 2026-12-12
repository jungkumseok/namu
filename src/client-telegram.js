import { Bot } from 'grammy';
import { AgentSession, closeTree, createDispatcher } from './agent.js';

// Telegram client. Each private chat gets its own AgentSession.
// Commands: /new starts a fresh conversation, /stop stops the current reply.
//
// Environment:
//   AGENT_TELEGRAM_TOKEN   token from @BotFather
//   AGENT_TELEGRAM_USERS   comma-separated numeric Telegram user ids
//   AGENT_GORI_*           optional: lets the agent give jobs to Namutgajis
//                          (see namutgaji-dispatch.js), with AGENT_GORI_TELEGRAM_CERT
//                          and AGENT_GORI_TELEGRAM_KEY
//
// Anyone can message a bot, and every reply costs money and can call your
// tools, so the bot only answers the allowed users. Messages from anyone else
// are ignored and their id is logged.

const MAX_MESSAGE_LENGTH = 4096;
const TYPING_INTERVAL_MS = 4000;

const token = process.env.AGENT_TELEGRAM_TOKEN;
const allowedUserIds = new Set(
  (process.env.AGENT_TELEGRAM_USERS ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
    .map(Number),
);

if (!token || allowedUserIds.size === 0) {
  console.error('Set AGENT_TELEGRAM_TOKEN and AGENT_TELEGRAM_USERS.');
  process.exit(1);
}

const bot = new Bot(token);
const sessions = new Map();
const queues = new Map();
// A finished job's report is a turn of its own in the chat that started it.
const dispatcher = await createDispatcher('telegram', ({ id }, text) => {
  const chatId = Number(id);
  enqueue(chatId, () => runTurn(chatId, text, { fromReport: true }));
});

function getSession(chatId) {
  let session = sessions.get(chatId);
  if (!session) {
    session = new AgentSession({ client: 'telegram', id: String(chatId), dispatcher });
    sessions.set(chatId, session);
  }
  return session;
}

function dropSession(chatId) {
  sessions.get(chatId)?.close();
  sessions.delete(chatId);
}

function splitMessage(text) {
  const parts = [];
  let rest = text.trim();
  while (rest.length > MAX_MESSAGE_LENGTH) {
    let cut = rest.lastIndexOf('\n', MAX_MESSAGE_LENGTH);
    if (cut <= 0) {
      cut = MAX_MESSAGE_LENGTH;
      // Don't cut an emoji in half.
      const code = rest.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut--;
    }
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

// Logs instead of throwing: a failed send must not abandon a turn midway.
async function sendText(chatId, text) {
  for (const part of splitMessage(text)) {
    try {
      await bot.api.sendMessage(chatId, part);
    } catch (err) {
      console.error(`Failed to send to chat ${chatId}:`, err);
    }
  }
}

async function runTurn(chatId, text, options) {
  const sendTyping = () => bot.api.sendChatAction(chatId, 'typing').catch(() => {});
  sendTyping();
  const typing = setInterval(sendTyping, TYPING_INTERVAL_MS);

  try {
    for await (const event of getSession(chatId).send(text, options)) {
      if (event.type === 'text') {
        await sendText(chatId, event.text);
      } else if (event.type === 'retry') {
        console.warn(`Retry ${event.attempt} in chat ${chatId}: ${event.error}`);
      } else if (event.type === 'result' && event.error) {
        console.error(`Turn failed in chat ${chatId}:`, event.error);
        await sendText(chatId, `Error: ${event.error}`);
      }
    }
  } catch (err) {
    console.error(`Session lost in chat ${chatId}:`, err);
    dropSession(chatId);
    await sendText(chatId, 'Something went wrong, so I started a new conversation. Please try again.');
  } finally {
    clearInterval(typing);
  }
}

// Runs a chat's messages in order, without making other chats wait.
function enqueue(chatId, job) {
  const tail = (queues.get(chatId) ?? Promise.resolve()).then(job).catch(console.error);
  queues.set(chatId, tail);
}

bot.use(async (ctx, next) => {
  if (ctx.chat?.type === 'private' && allowedUserIds.has(ctx.from?.id)) {
    await next();
  } else {
    console.warn(`Ignored update from user ${ctx.from?.id} in chat ${ctx.chat?.id}`);
  }
});

bot.command('start', (ctx) => ctx.reply('Hi, I\'m Namu. /new starts over, /stop stops my current reply.'));

bot.command('new', async (ctx) => {
  dropSession(ctx.chat.id);
  await ctx.reply('Started a new conversation.');
});

bot.command('stop', async (ctx) => {
  await sessions.get(ctx.chat.id)?.interrupt();
  await ctx.reply('Stopped.');
});

bot.on('message:text', (ctx) => {
  const chatId = ctx.chat.id;
  const { text } = ctx.message;
  enqueue(chatId, () => runTurn(chatId, text));
});

bot.catch((err) => console.error('Bot error:', err));

async function shutdown() {
  await bot.stop();
  await dispatcher?.close();
  for (const session of sessions.values()) session.close();
  await closeTree();
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

dispatcher?.start('Namu');
await bot.start({
  onStart: ({ username }) => console.log(`Namu is running as @${username}`),
});
