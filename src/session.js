import { query } from '@anthropic-ai/claude-agent-sdk';

export const MODEL = 'claude-opus-5-5';
export const WEB_TOOLS = ['WebSearch', 'WebFetch'];
// The key every caller gives its MCP server in mcpServers.
export const MCP_SERVER = 'namu';
const MCP_PREFIX = `mcp__${MCP_SERVER}__`;

// One conversation with an agent: a long-lived Claude Code process. It gets the
// tools of `mcpServers` (whose server must be under the key MCP_SERVER) and the
// built-in tools named in `builtinTools`, such as WEB_TOOLS, and nothing else.
// Run one send() at a time; the session keeps the context between them.
export class AgentSession {
  #query;
  #pending = [];
  #wake = null;
  #inTurn = false;
  #interrupted = false;
  #closed = false;

  constructor({ systemPrompt, mcpServers, builtinTools = [] }) {
    this.#query = query({
      prompt: this.#input(),
      options: {
        model: MODEL,
        systemPrompt,
        mcpServers,
        // Only these built-ins. Everything else is denied.
        tools: builtinTools,
        allowedTools: [`${MCP_PREFIX}*`, ...builtinTools],
        permissionMode: 'dontAsk',
        // Ignore ~/.claude and project config (CLAUDE.md, plugins, MCP servers).
        settingSources: [],
        strictMcpConfig: true,
        // Deliver user text as written. Otherwise the CLI runs "/commands" and
        // expands "@/path/to/file" into file contents, even with no tools.
        verbatimPrompts: true,
        persistSession: false,
        includePartialMessages: true,
      },
    });
  }

  // Sends a user message and yields what the agent does in response:
  //   { type: 'delta', text }         a piece of reply text, as it streams
  //   { type: 'text', text }          a complete block of reply text
  //   { type: 'tool', name, input }   the agent called a tool
  //   { type: 'retry', attempt, error, delayMs }   an API call failed and will be retried
  //   { type: 'result', error }       the turn ended; error is null on success
  async *send(text) {
    this.#pending.push({
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
    });
    this.#wake?.();
    this.#inTurn = true;
    this.#interrupted = false;

    try {
      while (true) {
        // Not `for await`: leaving that loop would end the query for good.
        const { value: message, done } = await this.#query.next();
        if (done) throw new Error('The agent process exited unexpectedly');

        yield* this.#toEvents(message);
        if (message.type === 'result') return;
      }
    } catch (err) {
      if (!this.#closed) throw err;
    } finally {
      this.#inTurn = false;
    }
  }

  // Stops the current turn. The session stays usable.
  async interrupt() {
    if (!this.#inTurn) return;
    this.#interrupted = true;
    await this.#query.interrupt();
  }

  close() {
    this.#closed = true;
    this.#wake?.();
    this.#query.close();
  }

  async *#input() {
    while (!this.#closed) {
      if (this.#pending.length > 0) {
        yield this.#pending.shift();
      } else {
        await new Promise((resolve) => {
          this.#wake = resolve;
        });
      }
    }
  }

  *#toEvents(message) {
    if (message.type === 'stream_event') {
      const { event } = message;
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        yield { type: 'delta', text: event.delta.text };
      }
    } else if (message.type === 'assistant' && !message.error) {
      for (const block of message.message.content) {
        if (block.type === 'text') {
          yield { type: 'text', text: block.text };
        } else if (block.type === 'tool_use') {
          yield { type: 'tool', name: block.name.replace(MCP_PREFIX, ''), input: block.input };
        }
      }
    } else if (message.type === 'system' && message.subtype === 'api_retry') {
      yield { type: 'retry', attempt: message.attempt, error: message.error, delayMs: message.retry_delay_ms };
    } else if (message.type === 'result') {
      yield { type: 'result', error: this.#resultError(message) };
    }
  }

  #resultError(message) {
    if (!message.is_error || this.#interrupted) return null;
    return message.subtype === 'success' ? message.result : message.errors.join('\n');
  }
}
