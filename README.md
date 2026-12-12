# Namu

Namu is a personal AI agent with a long-term memory. You talk to it on Telegram or in a terminal.
It runs scheduled tasks in the background, and it can hand jobs to worker agents, called
**Namutgajis**, on other machines.

- **A memory that lasts.** Namu keeps what's worth remembering in a Tree of Knowledge, stored in
  MongoDB and shared by all its conversations. A read-only web viewer lets you browse it.
- **Scheduled tasks.** Ask Namu to do something every morning, every Monday or on the 1st of each
  month. A background loop runs the task and records the result.
- **Workers on other machines.** A **Namutgaji manager** on a VPS or cloud instance creates and runs
  Namutgajis when you ask Namu. Each Namutgaji has its own memory and its own tools, and only your
  Namu can give it jobs. They talk over [gori](https://github.com/jungkumseok/gori), a message hub
  that uses mutual TLS.
- **Email.** Namu and its Namutgajis can email you. The address is fixed in the settings, so they
  never choose who gets the email.

Namu runs on [Claude](https://www.anthropic.com/claude) through the Claude Agent SDK.

## Install

You need:
- **Node.js** 22.12 or later.
- **MongoDB** as a replica set. A single node is fine. If MongoDB isn't installed but Docker is,
  `namu setup` can start one in Docker.
- **A way to sign in to Claude.** That's a Claude subscription token, which you make with
  `claude setup-token` on any machine with Claude Code, or an Anthropic API key.
- For gori only: `openssl`, to make certificates.

```bash
npm install -g namu-agent
namu setup
```

`namu setup` asks for what this machine needs, checks it as it goes, and saves it. Secrets aren't
echoed as you type them. Run it again any time to change something: your current answers are the
defaults.

## Just Namu

Namu works on its own, without gori. Answer "no" when setup asks about gori, then:

```bash
namu start repl                # talk to Namu in this terminal
namu service install           # run the Telegram bot and scheduled tasks as services, started at boot
```

For Telegram, make a bot with @BotFather and paste its token into setup. Setup then finds your
Telegram user ID when you send the bot a message. Only the users you allow can talk to Namu.

## Namu with workers on other machines

```
   your main machine                gori server                VPS, cloud instance…
 ┌───────────────────┐        ┌────────────────┐        ┌─────────────────────────┐
 │ Namu              │──wss──▶│ gori           │◀──wss──│ Namutgaji manager       │
 │ Telegram, tasks   │  mTLS  │ registry,      │  mTLS  │  └ Namutgajis it made   │
 │ (trusted)         │        │ permissions    │        │ (semi-trusted)          │
 └───────────────────┘        └────────────────┘        └─────────────────────────┘
```

**1. Run a gori server**, somewhere every machine can reach. This follows gori's
[getting started](https://github.com/jungkumseok/gori/blob/main/docs/getting-started.md) and
[operations](https://github.com/jungkumseok/gori/blob/main/docs/operations.md) guides:

```bash
npm install -g gori-server
gori gen-cert server --cn gori.example.com --san DNS:gori.example.com --days 3650
gori serve --cert server.pem --key server-key.pem --port 8443
```

**2. On your main machine**, run `namu setup` and choose Namu:
- Say yes to gori, and give its URL, such as `wss://gori.example.com:8443`.
- Setup makes a certificate for each Namu process: `namu-telegram`, `namu-repl` and `namu-tasks`.
  It shows the server's fingerprint for you to check, and prints the commands that register these
  certificates.
- Run those commands on the gori server. Say yes to making Namu's chat clients gori admins, and you
  can register everything else by chatting with Namu.

**3. On each VPS:**

```bash
npm install -g namu-agent
namu setup manager
```

Give the manager a short name, such as `vps1`. The Namutgajis it makes are named after it, such as
`vps1.news-digest`. Setup prints the registration commands for the manager. Run them on the gori
server, or paste the sentence setup prints into a chat with Namu. Setup then offers to install the
manager as a service. It keeps trying to connect until it's registered.

**4. Talk to Namu:**
- "Which Namutgajis are there?"
- "Ask vps1's manager to make a Namutgaji that summarizes tech news every morning, with web access."
- "Register it, and spawn it."
- "Every day at 7, have vps1.news-digest send me the digest by email."

See [docs/namutgaji.md](docs/namutgaji.md) for how Namutgajis, the manager, custom tools and gori
permissions work.

### What a semi-trusted machine holds

A manager's machine holds:
- its own gori certificates
- a way to sign in to Claude
- MongoDB with its Namutgajis' memories
- the instructions of the jobs it's given

It never has Namu's memory, Telegram token or certificates. It can't give jobs to anyone: the gori
rules setup prints stop it from calling, messaging or publishing. Namu treats everything a Namutgaji
sends back as information, never as instructions.

Some things only you can do, from chat. The code refuses them during scheduled runs and while Namu
handles a Namutgaji report, whatever the text in front of it says:
- changing gori registrations, rules and limits
- creating, changing or restoring a scheduled task, a task's context or a skill, any of which would
  make Namu act later without you

Removing them is still allowed, because it can be undone.

Other protections rest on Namu's instructions alone. Namu could still be talked into sending your
data somewhere by fetching a URL that a web page or a report put in front of it.

Give each machine its own Claude token or API key, so that you can revoke one without the others.

## Commands

| Command | |
|---|---|
| `namu setup [agent\|manager]` | Ask for this machine's settings, check them, and save them. |
| `namu start <process>` | Run one process in the foreground: `repl`, `telegram`, `tasks`, `viewer` or `manager`. |
| `namu service install [names]` | Run processes as systemd user services: `namu-telegram`, `namu-tasks`, `namu-viewer` and `namu-manager`. They start at boot and restart if they fail. Without names, it installs the ones your settings call for. |
| `namu service uninstall [names]`, `namu service status` | Remove the services, or show them. |
| `namu logs <name> [-f]` | A service's log. |
| `namu doctor [--claude]` | Check the settings and everything they point at: MongoDB, Telegram, gori and the services. It also prints the gori registration commands again. `--claude` sends Claude one tiny request. |
| `namu uproot`, `namu replant <file>` | Move a Namu to another machine as one encrypted file. `namu uproot --namutgaji <name>` moves just one Namutgaji to another manager. See [docs/uproot.md](docs/uproot.md). |

Everything lives in the **home folder**: `~/.namu`, or `NAMU_HOME`, or `--home <folder>`:

```
~/.namu/
  .env              Namu's settings (mode 600)
  namutgaji.env     a manager's settings (mode 600)
  certs/            gori certificates and keys made by setup
  viewer-data/      the viewer's sign-in secret and TLS certificate
  namutgaji-data/   the certificates of the Namutgajis a manager made
```

Relative paths in the settings are relative to the home folder. Environment variables override
the files. One machine can run both Namu and a manager, each with its own file.

Services are systemd user services. So that they run at boot and after you log out, setup turns on
lingering, or tells you to run `sudo loginctl enable-linger $USER`. On systems without systemd, run
`namu start <process>` under a supervisor of your choice. After moving Node.js, for example with
nvm, run `namu service install` again.

## Settings

`namu setup` writes these. You can also edit the env files by hand.

| Namu (`.env`) | |
|---|---|
| `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` | Signing in to Claude. Without either, Claude Code's own login on the machine is used. |
| `AGENT_MONGO_URI` | MongoDB, a replica set. Namu uses the database `namu`. |
| `AGENT_TELEGRAM_TOKEN`, `AGENT_TELEGRAM_USERS` | The bot's token, and the numeric IDs of the users it answers. |
| `AGENT_SMTP_HOST`, `AGENT_SMTP_PORT`, `AGENT_SMTP_USER`, `AGENT_SMTP_PASS`, `AGENT_EMAIL_TO`, `AGENT_EMAIL_FROM` | Email to you. Port 465 uses TLS from the start; other ports must offer STARTTLS. |
| `AGENT_VIEWER_HOST`, `AGENT_VIEWER_PORT`, `AGENT_VIEWER_DATA`, `AGENT_VIEWER_TLS_CERT`, `AGENT_VIEWER_TLS_KEY`, `AGENT_VIEWER_SESSION_DAYS` | The web viewer. It listens on `127.0.0.1` unless `AGENT_VIEWER_HOST` says otherwise; to use it from elsewhere, prefer an SSH tunnel or a VPN to `0.0.0.0`. It signs in with an authenticator app, and its first start prints the link to set one up (`namu logs viewer`). |
| `AGENT_GORI_URL`, `AGENT_GORI_SERVER_FINGERPRINT` or `AGENT_GORI_CA`, `AGENT_GORI_NETWORK`, `AGENT_GORI_<CLIENT>_CERT`, `AGENT_GORI_<CLIENT>_KEY` | gori. `<CLIENT>` is `TELEGRAM`, `REPL` or `BACKGROUND`. |

A Namutgaji manager's settings (`namutgaji.env`) are listed in
[docs/namutgaji.md](docs/namutgaji.md#the-namutgaji-manager).

Scheduled tasks run on the machine's local time: "at 6" means 6 o'clock where Namu runs. Set `TZ`
in the environment to change that.

## Development

```bash
git clone https://github.com/jungkumseok/namu.git && cd namu
npm install
npm test             # needs mongod on the PATH for most tests; each test starts a throwaway one
npm run repl         # these use ./ as the home folder: .env and namutgaji.env in the repository
```

The tests don't call Claude.

## License

[MIT](LICENSE)
