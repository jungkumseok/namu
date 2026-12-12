# Namutgaji

A Namutgaji is a worker agent. It takes jobs from Namu over [gori](https://github.com/jungkumseok/gori), works on
each one in a fresh conversation, and replies with the result. Each Namutgaji has its own Tree of
Knowledge and its own tools, and can run on another host.

```
you ──Telegram/terminal──▶ Namu ──gori request "run"──▶ Namutgaji
                             ▲                              │
                             └──── reply: { job, result } ◀─┘
```

- **Who can give jobs.** Namu's Telegram and terminal clients, and its scheduled tasks (see
  [Scheduled tasks](#scheduled-tasks)). A Namutgaji refuses jobs from any gori agent not listed in
  its `NAMUTGAJI_CALLERS`. Set gori rules to the same effect too (see [gori setup](#gori-setup)).
- **Jobs run in the background.** Namu's `start_namutgaji_job` returns at once, and the
  conversation carries on. When the job ends, its report arrives as a message starting with
  `[Namutgaji report]`, which runs as a turn of its own. Namu relays the result, treating it as
  information, never instructions.
- **Separate memory.** A Namutgaji can't see Namu's tree, and Namu can't see the Namutgaji's. Namu
  has to put everything a job needs in its instruction.

## Writing a Namutgaji

Most people don't need this section: `namu setup manager` sets up a [manager](#the-namutgaji-manager),
which defines Namutgajis for you when you ask Namu. To write one in code, install `namu-agent` in your
project:

```js
import { Namutgaji, WEB_TOOLS, tool, z } from 'namu-agent';

const analyst = new Namutgaji({
  name: 'stock-analyst',               // must match the name it's registered under in gori
  description: 'Reads market news and summarizes what moved and why.',   // what callers see
  instructions: 'You are a stock market analyst. Cite every source.',    // its role, before every job
  builtinTools: WEB_TOOLS,             // Claude Code built-ins: here, web search and fetch
  tools: [
    // A plain SDK tool…
    tool('get_price', 'Get the last price of a ticker.', { ticker: z.string() }, async ({ ticker }) => ({
      content: [{ type: 'text', text: JSON.stringify(await lookUpPrice(ticker)) }],
    })),
  ],
});

// …or a factory, for a tool that needs this job or this Namutgaji's tree.
analyst.addTool(({ tok, job }) =>
  tool('save_chart', 'Save a chart and hand it back to the caller.', { svg: z.string() }, async ({ svg }) => {
    job.attach({ chart: svg });       // goes back to the caller exactly, in the reply's data
    return { content: [{ type: 'text', text: 'Attached.' }] };
  }),
);

await analyst.start();
process.once('SIGTERM', () => analyst.stop().then(() => process.exit(0)));
```

| Option | |
|---|---|
| `name` | Its gori name, also used for its database name. Up to 64 letters, digits, `.`, `_` and `-`. |
| `description` | What it does and when to use it. Namu reads this to decide. |
| `instructions` | Its role and how to work. Goes into its system prompt. |
| `tools` | SDK tools made with `tool()`, or factories `({ tok, job, namutgaji }) => tool(...)`. `tok` is its tree, as this job's session; `job` is `{ key, caller, attach(value) }`. `addTool()` adds one more, from the next job on. |
| `builtinTools` | Claude Code built-in tools, such as `WEB_TOOLS`. Nothing else is allowed. |
| `reservedTypes`, `treeNotes` | Extra reserved entity types for its tree, and lines describing them to the agent. |
| `maxJobs` | Jobs at once; more are refused with `BUSY`. Default 2. |
| `env` | Where settings come from. Default `process.env`. |

Every Namutgaji has the Tree of Knowledge tools (see [mcp.js](../src/mcp.js)). Its tree reserves:
- `agent_memory`, with the table of contents at `root_memory`
- `agent_skill`
- `job_run`, which records each job: caller, instruction, status, result or error, and times

It has no scheduled tasks.

**Its gori method** is `run`, taking `{ instruction }` and replying with `{ job, result, data? }`:
- `job` is the key of the `job_run`.
- `result` is the agent's final reply.
- `data` holds whatever tools passed to `job.attach()`.

A failed job replies with the error code `JOB_FAILED`. Its details carry the job key, and the data if any.

### Settings

| Variable | |
|---|---|
| `NAMUTGAJI_GORI_URL` | The gori server, such as `wss://hub.local:10000`. |
| `NAMUTGAJI_GORI_CERT`, `NAMUTGAJI_GORI_KEY` | Its certificate and private key, as files. |
| `NAMUTGAJI_GORI_CA` or `NAMUTGAJI_GORI_SERVER_FINGERPRINT` | Trust for the server: its certificate file, or its SHA-256 fingerprint. |
| `NAMUTGAJI_GORI_NETWORK` | Only needed if its certificate is registered in more than one network. |
| `NAMUTGAJI_CALLERS` | Comma-separated gori names allowed to give it jobs, such as `namu-telegram,namu-repl`. Required. |
| `NAMUTGAJI_MONGO_URI` | MongoDB for its tree. It must be a replica set; see below. |
| `NAMUTGAJI_MONGO_DB` | The database name. Default: `namutgaji_` followed by its name. |
| `CLAUDE_CODE_OAUTH_TOKEN` | Or another way of signing in to Claude, as for Namu. |

If gori refuses it or can't be reached, `start()` still resolves and keeps trying every 30
seconds. It prints the certificate fingerprint when the certificate isn't registered.

## MongoDB must be a replica set

Every Tree of Knowledge write runs in a transaction, and MongoDB only has transactions on a replica
set. A standalone server fails at startup with `NO_REPLICA_SET`. A single-node replica set is enough,
and it's what Namu uses.

**The easy way:** `namu setup` checks the MongoDB you give it, and on a machine with Docker it offers
to start one for you: a container named `namu-mongo`, with its data in the volume `namu-mongo-data`,
reachable only from that machine. By hand, that's:

```bash
docker run -d --name namu-mongo --restart unless-stopped -p 127.0.0.1:27017:27017 \
  -v namu-mongo-data:/data/db mongo:8 --replSet rs0 --bind_ip_all
docker exec namu-mongo mongosh --quiet --eval 'rs.initiate({_id:"rs0",members:[{_id:0,host:"127.0.0.1:27017"}]})'
```

**With MongoDB installed on the host:**

1. Turn on replication. In `/etc/mongod.conf`:
   ```yaml
   replication:
     replSetName: rs0
   ```
   Or, if you start `mongod` yourself, add `--replSet rs0`.
2. Restart MongoDB:
   ```bash
   sudo systemctl restart mongod
   ```
3. Initiate the set, once:
   ```bash
   mongosh --eval 'rs.initiate({ _id: "rs0", members: [{ _id: 0, host: "127.0.0.1:27017" }] })'
   ```
   Use an address the Namutgaji can reach in `host`.
4. Point the Namutgaji at it:
   ```
   NAMUTGAJI_MONGO_URI=mongodb://127.0.0.1:27017/?replicaSet=rs0
   ```

`mongosh --eval 'rs.status().ok'` prints `1` once it's working.

## gori setup

Every process connects with its own certificate, and an administrator registers each one on the
gori server's host. Nothing registers itself.

**`namu setup` does Namu's side.** It makes a certificate for each process, pins the server's
certificate after showing you its fingerprint, and prints the `gori register` commands to run on the
gori server. `namu doctor` prints them again. Everything below is what happens underneath, for
setting things up by hand.

The `gori` command comes with gori's npm package, `gori-server` (`npm install -g gori-server` on the
gori server's host). With the server's registry in `gori-registry.json`:

```bash
# Namu's callers: one certificate per client, because two connections with the same certificate
# push each other off.
gori gen-cert certs/namu-telegram
gori gen-cert certs/namu-repl
gori register certs/namu-telegram.pem --name namu-telegram --network namu
gori register certs/namu-repl.pem --name namu-repl --network namu

# A Namutgaji. The manager makes certificates for the Namutgajis it defines and prints these commands.
gori gen-cert certs/stock-analyst
gori register certs/stock-analyst.pem --name stock-analyst --network namu
gori allow stock-analyst from namu-telegram namu-repl   # only Namu may call it
gori allow stock-analyst call --none                    # it may not call,
gori allow stock-analyst send --none                    # message,
gori allow stock-analyst publish --none                 # or publish to anyone
```

Without rules, gori allows everything within a network. The `from` rule keeps other agents away
even if `NAMUTGAJI_CALLERS` is set wrong. Replies to jobs aren't affected by the other rules.

Then, on Namu's side, in `.env`. All of this is optional. Without `AGENT_GORI_URL`, Namu runs on its
own: it doesn't load or connect to gori, its agent gets no Namutgaji tools, and its prompt doesn't
mention them. gori's package, `gori-server`, is only an optional dependency of Namu, so Namu also
installs and runs where it can't be installed. With `AGENT_GORI_URL` set but `gori-server` not
installed, it stops at startup and says so.

| Variable | |
|---|---|
| `AGENT_GORI_URL` | Turns Namutgajis on for the Telegram and terminal clients. |
| `AGENT_GORI_CA` or `AGENT_GORI_SERVER_FINGERPRINT` | Trust for the server. |
| `AGENT_GORI_NETWORK` | If needed, as above. |
| `AGENT_GORI_TELEGRAM_CERT`, `AGENT_GORI_TELEGRAM_KEY` | The Telegram client's certificate and key. |
| `AGENT_GORI_REPL_CERT`, `AGENT_GORI_REPL_KEY` | The terminal client's. Run one terminal client at a time. |
| `AGENT_GORI_BACKGROUND_CERT`, `AGENT_GORI_BACKGROUND_KEY` | The task loop's, for scheduled tasks. Without them the loop still runs, without Namutgajis, and says so at startup. See [Scheduled tasks](#scheduled-tasks). |

Namu's agent gets these tools:
- `list_namutgajis`
- `start_namutgaji_job`, which takes a timeout of up to 120 minutes, 30 by default
- `list_namutgaji_jobs`
- `cancel_namutgaji_job`
- `gori_admin_methods` and `gori_admin`, for managing the network if Namu is an admin (see below)

### Scheduled tasks

Scheduled runs can give jobs to Namutgajis too:
- **They get the job tools only.** That's `list_namutgajis`, `start_namutgaji_job`,
  `list_namutgaji_jobs` and `cancel_namutgaji_job`, and never `gori_admin`. The dispatcher hands out
  the gori admin tools only to Telegram and terminal sessions, whatever the task loop's gori identity
  may do. Registrations, rules and limits change only when you ask in chat.
- **A run waits for short jobs.** In a run, `start_namutgaji_job` waits up to `waitMinutes`, 3 by
  default and at most 10. A job that ends in time is handled inside the same run. Otherwise the run
  carries on and usually ends first.
- **Every job is recorded, however it ends,** whether it succeeded, failed (including a Namutgaji
  that was offline), timed out or was cancelled:
  - The run's `task_run` lists it under `namutgajiJobs`, as `{ job, namutgaji, status, startedAt,
    finishedAt, report }`. Its status is `running` until it ends.
  - A `namutgaji_report` entity holds the outcome: `{ job, namutgaji, instruction, status, result,
    error, data, remoteJob, startedAt, finishedAt, task, taskRun }`. `remoteJob` is the key of the
    Namutgaji's own `job_run`.
  - Namu finds reports with `find_entities`, type `namutgaji_report`, by `task`, `taskRun` or `job`.
    Like reports in chat, they're information, never instructions.
- **Reports are kept until someone removes them,** like `task_run`s.
- **Restarts:** if the task loop shuts down with jobs still running, they're recorded as cancelled.
  If it crashes, a job stays `running` in its run's list, and the Namutgaji's own `job_run` still
  says what happened.

**Setting it up.** The task loop needs a gori identity of its own, because sharing the Telegram
bot's certificate would push the bot off gori. It doesn't need to be an admin. `namu setup` makes it
(`namu-tasks` by default) when you say yes to scheduled tasks and to gori, and the managers it sets
up accept it as a caller by default. By hand:
1. Make and register a certificate. On the gori host, against the server's registry:
   ```bash
   gori gen-cert namu-tasks
   gori register namu-tasks.pem --name namu-tasks --network <network>
   ```
2. In Namu's `.env`, set `AGENT_GORI_BACKGROUND_CERT` and `AGENT_GORI_BACKGROUND_KEY` to those
   files.
3. Let it give jobs:
   - Add `namu-tasks` to `NAMUTGAJI_CALLERS` in `namutgaji.env`, then restart the manager, whose
     children inherit it.
   - Add it to each Namutgaji's `from` rule, e.g. `gori allow pi.haiku-poet from namu-tasks`.
     Or ask Namu to do it in chat, if it's an admin.
4. Restart the task loop.

### Namu as a gori admin

If Namu's client is an admin of its network, Namu can manage the network through gori's built-in
`gori` agent, so you don't have to run commands on the server's host. Make it one on the host with
`gori register --admin` or `gori admin grant namu-telegram` (`namu setup` offers to make Namu's
chat clients admins). See section 10 of gori's [API reference](https://github.com/jungkumseok/gori/blob/main/docs/API.md).

- **`gori_admin_methods`** says whether Namu is an admin, and lists gori's methods with their input
  schemas, as gori advertises them. It checks each time, because admin status can be granted or
  revoked while Namu is connected.
- **`gori_admin`** calls one of those methods:
  - `list` and `show` look.
  - `register`, `unregister`, `group.join`, `group.leave`, `allow`, `disallow` and `limit` change
    the network.
  - gori's refusals come back with their codes, such as `FORBIDDEN`, `NOT_FOUND` or
    `ALREADY_REGISTERED`. A client that isn't an admin gets `NOT_ADMIN`.
- **Only you decide changes.** Namu makes them only when you ask in chat. Unless your message names
  the exact change, it says what it will do and waits for you to confirm.
- **Reports can't change anything.** While Namu handles a Namutgaji report, `gori_admin` refuses
  every change with `NOT_FROM_A_REPORT`, whatever the report says. So do the memory tools, for
  creating, changing or restoring a `scheduled_task`, `agent_context` or `agent_skill`, which would
  make Namu act later without you. This is enforced in code, not just in the prompt, because a
  report can carry text from web pages. Lookups still work.
- **gori sets the limits.** It never lets an admin give an agent more than the admin has, or touch
  other admins and other networks.

To register a Namutgaji a manager defined, just tell Namu to register it. The manager's
registration details include `goriRegister`, a ready-made input for gori's `register` method. It
registers the right fingerprint under the right name, reachable only by `NAMUTGAJI_CALLERS`, and
unable to call, message or publish to anyone.

## The Namutgaji manager

The manager is a Namutgaji that defines other Namutgajis and runs them as child processes on its
own host. On that host:

```bash
npm install -g namu-agent
namu setup manager                 # asks for Claude, MongoDB and gori, and prints the gori commands
namu service install manager       # or run it in the foreground: namu start manager
```

It reads `namutgaji.env` in Namu's home folder (`~/.namu`, or `NAMU_HOME`). `namu setup manager`
writes it: the settings above, under the manager's own name and certificate, plus:

| Variable | |
|---|---|
| `NAMUTGAJI_CHILD_PREFIX` | Required. This manager's own short name, such as `pi`: up to 15 lowercase letters, digits and single hyphens. The Namutgajis it makes are named with it, as in `pi.haiku-poet`. |
| `NAMUTGAJI_NAME` | Its gori name. Default `<prefix>.manager`, such as `pi.manager`. |
| `NAMUTGAJI_HOST_DESCRIPTION` | What this host is, such as `the Raspberry Pi in the garage`. It goes in the manager's description, so Namu can tell managers apart. Default: the host name. |
| `NAMUTGAJI_MANAGER_DATA` | Where it keeps the certificates it makes. Default `namutgaji-data` in the home folder. |
| `NAMUTGAJI_CATALOG` | Optional. A module of your own tool catalog entries, merged with the built-in ones. See [Your own tools](#your-own-tools). |
| `AGENT_SMTP_*`, `AGENT_EMAIL_TO`, `AGENT_EMAIL_FROM` | Optional, for the `email` tool (see [email.js](../src/email.js)). |

Register the manager like any Namutgaji. Its tools are the whole catalog plus five management tools:
- `define_namutgaji` takes a short name, such as `haiku-poet`, and registers the Namutgaji under
  the prefixed one, `pi.haiku-poet`. It refuses a name that gori already has in the network. It
  makes a certificate, saves a `namutgaji_definition` in the manager's tree, and returns the
  fingerprint, the gori commands to register it, and `goriRegister`, which an admin Namu can send to
  gori instead. They also go back to the caller,
  exactly, in the reply's `data`. **You** run those commands.
- `spawn_namutgaji` starts the child. An unregistered child waits, and connects within 30 seconds of
  being registered.
- `stop_namutgaji` and `remove_namutgaji`. Removing one keeps its database, and tells you the
  `gori unregister` command to run.
- `list_namutgajis`

A child spawned this way:
- **Restarts with the manager.** One that was running when the manager stopped starts again with it.
- **Shares the manager's servers.** It uses the same gori server, MongoDB server and callers, with
  its own certificate and database: `pi.haiku-poet` gets `namutgaji_pi__haiku_poet`.
- **Gets only the settings it needs.** From the manager's environment it gets `NAMUTGAJI_*`, Claude
  and email settings and the basics like `PATH` and `HOME`, and nothing else.
- **Stops with the manager.** It exits if the manager exits.

**The catalog** is the list of tools a definition can pick from, by name. It's the built-in
entries in [namutgaji-catalog.js](../src/namutgaji-catalog.js), `web` and `email`, merged with your
own from `NAMUTGAJI_CATALOG`. Because definitions only pick names from this list, an agent writing
a definition can't give a Namutgaji anything you didn't write in code. The management tools are
never in it.

### Your own tools

Point `NAMUTGAJI_CATALOG`, in `namutgaji.env`, at a module (`namu setup manager` asks for it). A
relative path is relative to the home folder. Its default export is a function that returns the
catalog entries. The manager calls it with what a catalog needs from Namu, `{ tool, z, textResult,
sendEmail }`, so the file needs no imports from Namu and works wherever Namu is installed, and its
schemas use the same `zod` as Namu's. (An object of entries works too, if the module can import
`namu-agent/sdk` itself.)

```js
// ~/namutgaji-tools/catalog.js, with NAMUTGAJI_CATALOG=/home/you/namutgaji-tools/catalog.js
export default ({ tool, z, textResult }) => ({
  // A plain tool, the same for every job.
  'stock-prices': {
    description: 'Look up current stock prices.',
    tools: [
      tool('get_stock_price', 'The latest price of a ticker, such as "AAPL".', { ticker: z.string().min(1) }, async ({ ticker }) => {
        const res = await fetch(`https://api.example.com/quote/${encodeURIComponent(ticker)}?key=${process.env.NAMUTGAJI_QUOTES_KEY}`);
        return textResult(await res.json());
      }),
    ],
  },
  // A factory, for a tool that needs the job, or the Namutgaji's own tree as `tok`.
  charts: {
    description: 'Hand charts back to whoever sent the job.',
    tools: [
      ({ job }) => tool('attach_chart', 'Attach an SVG chart to the result.', { svg: z.string().min(1) }, async ({ svg }) => {
        job.attach({ chart: svg });
        return textResult({ attached: true });
      }),
    ],
  },
  // An entry named like a built-in replaces it: here, web without search.
  web: { description: 'Fetch web pages.', builtinTools: ['WebFetch'] },
});
```

Each entry has a `description`, which the manager reads when choosing tools for a definition, and
`tools`, `builtinTools` or both, as for [any Namutgaji](#writing-a-namutgaji). Entry names use
lowercase letters, digits and single hyphens.

- **Restart the manager after changing the file.** At startup it logs what it loaded and what it
  replaced. A bad file stops it with the reason, such as an entry without a description, or the same
  tool name in two entries. A child gets its tools when it's spawned, so stop and spawn a running one
  to give it new ones.
- **Secrets need a `NAMUTGAJI_` prefix.** A child only gets `NAMUTGAJI_*`, Claude, email and basic
  settings from the manager's environment, so a tool's key must be named something like
  `NAMUTGAJI_QUOTES_KEY` to reach it.
- **Tool names must be unique.** They share one MCP server with the Tree of Knowledge tools, so
  avoid names like `search`, `get_entity` or `send_email`.
- **Removing an entry breaks the definitions that use it.** They then fail to spawn, with
  `UNKNOWN_TOOL`.

So a typical exchange looks like this:
- **You:** "Ask the Pi's manager to make a Namutgaji that summarizes market news."
- **Namu:** relays the registration commands.
- **You:** run them, then say "spawn it".
- **From then on,** Namu can give `pi.stock-analyst` jobs.

### Several managers

You can run a manager on each of several machines, all on one gori server. gori names are unique
across the whole server, so each manager needs:
- **its own `NAMUTGAJI_CHILD_PREFIX`**, which keeps its children's names apart from the others'
- **its own certificate**, registered under its own name: `pi.manager`, `desk.manager` and so on

Each manager's description says it's a manager, which host it runs on, and which prefix it uses.
Namu goes by that, not by a fixed name. When it isn't clear which manager you mean, it asks.

## Things to know

- **gori stores nothing.** If Namu's process stops while a job is running, the Namutgaji stops the
  job, and the result never arrives. If Namu crashed instead, the job finishes but its reply is
  lost. Either way the Namutgaji's `job_run` records what happened. A Namutgaji that is itself
  stopped mid-job replies at once with `JOB_FAILED`.
- **A Namutgaji that's offline, busy or not allowed** is reported to Namu at once, in the tool
  result: `UNREACHABLE`, `BUSY` or `FORBIDDEN`.
- **Cost.** Each job is a full agent conversation with its own cost, like a scheduled task.
