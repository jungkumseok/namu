# Changelog

## 0.1.0

The first release on npm, as `namu-agent`.

- **The `namu` command:** `setup`, `start`, `service`, `logs`, `doctor`, `uproot` and `replant`.
- **`namu setup`** sets up Namu or a Namutgaji manager on a machine:
  - It signs in to Claude with a token or an API key, and checks MongoDB. With Docker, it can start
    a MongoDB replica set.
  - It finds your Telegram user ID when you message the bot.
  - It sets up email and the web viewer.
  - For gori, it makes a certificate for each process, shows the server's certificate fingerprint
    for you to check before trusting it, and prints the registration commands.
- **Services:** `namu service install` runs Namu's processes as systemd user services.
- **A home folder** for settings and data: `~/.namu`, `NAMU_HOME` or `--home`. Relative paths in
  the settings are relative to it.
- **gori:** Namu now uses the published `gori-server` package, still an optional dependency.
- **Tool catalogs:** a catalog's default export can be a function. The manager calls it with
  `{ tool, z, textResult, sendEmail }`, so the catalog needs no path to Namu.
- **Library use:** `import { Namutgaji, tool, z } from 'namu-agent'`, and `namu-agent/sdk` for
  catalogs.
- **Security:**
  - Scheduled runs, and chat turns handling a Namutgaji report, can no longer create, change or
    restore a `scheduled_task`, `agent_context` or `agent_skill`. The tools refuse it in code with
    `NOT_IN_A_SCHEDULED_RUN` or `NOT_FROM_A_REPORT`. Removing one is still allowed.
  - The viewer listens on `127.0.0.1` by default instead of `0.0.0.0`.
- **Moving one Namutgaji:** `namu uproot --namutgaji <name>` packs one Namutgaji (its definition,
  certificate and memory), and `namu replant` adds it to another manager, with that manager's
  prefix and a new certificate. `--name` picks another name; `--keep-name` keeps the old name,
  certificate and gori registration. A manager now also finds a Namutgaji by a full name with
  another manager's prefix.
- **MongoDB help:** when MongoDB isn't a ready replica set, `namu setup` and `namu doctor` say
  whether it's standalone, configured but not initiated, or initiated under another name or address,
  and print the steps to fix it on that machine.
- **Tests:** `npm test` runs the tests that don't need a model. Each starts its own throwaway
  MongoDB.
