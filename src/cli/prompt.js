import readline from 'node:readline';

// Questions on the terminal for `namu setup`. Answers can also be piped in, one
// per line, which is how the tests drive it. Secrets aren't echoed.
export class Prompter {
  #rl;
  #tty;
  #lines = [];
  #waiting = null;
  #closed = false;
  #muted = false;
  #output;

  constructor({ input = process.stdin, output = process.stdout } = {}) {
    this.#output = output;
    this.#tty = Boolean(input.isTTY && output.isTTY);
    this.#rl = readline.createInterface({ input, output, terminal: this.#tty });
    this.#rl.on('line', (line) => {
      if (this.#waiting) {
        const resolve = this.#waiting;
        this.#waiting = null;
        resolve(line);
      } else {
        this.#lines.push(line);
      }
    });
    this.#rl.on('close', () => {
      this.#closed = true;
      this.#waiting?.(null);
      this.#waiting = null;
    });
    this.#rl.on('SIGINT', () => {
      this.#output.write('\nSetup cancelled. Nothing was saved.\n');
      process.exit(130);
    });
    if (this.#tty) {
      // While muted, show the question but not what's typed.
      const write = this.#rl._writeToOutput.bind(this.#rl);
      this.#rl._writeToOutput = (text) => {
        if (!this.#muted) return write(text);
        const prompt = this.#rl.getPrompt();
        if (prompt && text.startsWith(prompt)) write(prompt);
        else if (text.includes('\n') || text.includes('\r')) write('\n');
      };
    }
  }

  say(text = '') {
    this.#output.write(`${text}\n`);
  }

  async #line(question, { secret = false } = {}) {
    if (this.#tty) {
      this.#rl.setPrompt(question);
      this.#muted = secret;
      // Keep the cursor after anything typed ahead, so it stays in order.
      this.#rl.prompt(true);
    } else {
      this.#output.write(question);
    }
    let line;
    if (this.#lines.length > 0) line = this.#lines.shift();
    else if (this.#closed) line = null;
    else line = await new Promise((resolve) => (this.#waiting = resolve));
    this.#muted = false;
    if (!this.#tty) this.#output.write(secret || line === null ? '\n' : `${line}\n`);
    return line;
  }

  // A text answer. `fallback` is what an empty answer means; `check(value)`
  // returns an error message, or nothing when the value is fine.
  async ask(question, { fallback, secret = false, check, hint, showFallback = true } = {}) {
    const shown = !showFallback || fallback === undefined || fallback === '' ? '' : secret ? ' [keep the current one]' : ` [${fallback}]`;
    for (;;) {
      const line = await this.#line(`${question}${shown}${hint ? ` (${hint})` : ''}: `, { secret });
      if (line === null) {
        if (fallback !== undefined) return fallback;
        throw new Error(`Setup needs an answer to "${question}"`);
      }
      const value = line.trim() || fallback || '';
      const problem = check?.(value);
      if (!problem) return value;
      this.say(`  ${problem}`);
      if (this.#closed && this.#lines.length === 0) throw new Error(`${question}: ${problem}`);
    }
  }

  async confirm(question, fallback = true) {
    const answer = await this.ask(`${question} ${fallback ? '[Y/n]' : '[y/N]'}`, {
      fallback: fallback ? 'y' : 'n',
      showFallback: false,
      check: (value) => (/^(y|yes|n|no)$/i.test(value) ? null : 'Answer y or n.'),
    });
    return /^y/i.test(answer);
  }

  // One of `options` ([{ value, label }]), by number.
  async choose(question, options, fallbackValue) {
    this.say(question);
    options.forEach((option, i) => this.say(`  ${i + 1}) ${option.label}`));
    const fallbackIndex = options.findIndex((option) => option.value === fallbackValue);
    const answer = await this.ask('Choose', {
      fallback: fallbackIndex === -1 ? undefined : String(fallbackIndex + 1),
      check: (value) => (/^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= options.length ? null : `Choose 1 to ${options.length}.`),
    });
    return options[Number(answer) - 1].value;
  }

  close() {
    this.#rl.close();
  }
}
