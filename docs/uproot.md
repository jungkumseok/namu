# Uproot and replant

To move Namu to another machine, **uproot** packs its state into one encrypted file, and
**replant** restores it there.

```bash
namu uproot                      # writes namu-<host>-<date>.uproot in the current folder
namu uproot --out namu.uproot
```

```bash
namu replant namu.uproot
```

Both work on Namu's home folder: `~/.namu`, or `NAMU_HOME`, or `--home <folder>`.

Both ask for a passphrase. Uproot asks for it twice and wants at least 12 characters, because the
file holds your tokens, passwords and private keys. To run either without a terminal, set
`NAMU_UPROOT_PASSPHRASE`.

## What's in the file

| What | Where it comes from |
|---|---|
| `.env` and `namutgaji.env` | The home folder. |
| Certificates and keys | Every file a `*_CERT`, `*_KEY` or `*_CA` variable in them names, such as `AGENT_GORI_TELEGRAM_CERT`. A variable that isn't a file, like an API key, is left as it is. |
| The viewer's data | `AGENT_VIEWER_DATA`, `./viewer-data` by default: its sign-in secret, sessions and certificate. |
| The manager's data | `NAMUTGAJI_MANAGER_DATA`, `./namutgaji-data` by default: the certificates of the Namutgajis it made. |
| Namu's Tree of Knowledge | The `namu` database on `AGENT_MONGO_URI`: every collection, document and index. |
| The Namutgajis' trees | Every `namutgaji_*` database on `NAMUTGAJI_MONGO_URI`. Other apps' databases on the same server are left out. |

What it leaves out:
- **Code.** Namu itself, and the module `NAMUTGAJI_CATALOG` names. Uproot reminds you about the
  catalog. Install Namu on the new machine with `npm install -g namu-agent`, and copy the catalog.
- **Settings kept anywhere else**, such as environment variables you set for a process yourself, and
  the systemd services: run `namu service install` again on the new machine.

**Namu can keep running while you uproot.** Each database is read as one snapshot, so its
collections agree with each other.

**The file is protected.** It's written with mode `600`. Its contents are compressed and encrypted
with AES-256-GCM, under a key derived from your passphrase with scrypt. A wrong passphrase or a
damaged file fails cleanly, and nothing in it can be read without the passphrase.

## Replanting

Install Namu on the new machine (`npm install -g namu-agent`), then run `namu replant <file>`. It
restores into the home folder. Replant checks everything before it writes anything:
- **The file:** the passphrase and the file's integrity.
- **MongoDB:** that it's reachable and is a replica set. If it isn't one yet, see "MongoDB must be a
  replica set" in [namutgaji.md](namutgaji.md); with Docker, `namu setup` can start one, and
  `--mongo-uri` points the restored settings at it.
- **Conflicts:** an existing env file, certificate or data folder, or a database that isn't empty,
  stops it with a list, and nothing changes. `--force` replaces them, dropping those databases first.

Then it:
- **Writes the env files** with mode `600`, and the other files and folders with the modes they had.
- **Moves files named by absolute paths.** A file or folder named by an absolute path, which may not
  exist on the new machine, goes inside the home folder. Files from inside the old home folder keep
  their path in it; those from elsewhere go under `replanted/<variable>/`. Either way the variable
  in the env file is changed to point there. Relative paths stay as they were.
- **Restores the databases** into the MongoDB the restored env files name, with their indexes, and
  checks every collection's document count.

| Option | |
|---|---|
| `--mongo-uri <uri>` | Use this instead of `AGENT_MONGO_URI`, and write it into the restored `.env`. |
| `--namutgaji-mongo-uri <uri>` | The same for `NAMUTGAJI_MONGO_URI` in `namutgaji.env`. |
| `--force` | Replace existing files, folders and databases. |

## Before you start the new one

- **Stop the old Namu first.** Two copies running at once would both poll the Telegram bot, which
  Telegram refuses. In gori, the second connection with the same certificate pushes the first off.
- **Check it.** `namu doctor` checks the settings, MongoDB and the gori server from the new machine.
  The gori certificates come along, so their registrations still hold.
- **Start it.** `namu service install`, or `namu start <process>`.
- **Delete the file when you're done.** Keep the uproot file and its passphrase as safe as the
  secrets inside.

## Moving one Namutgaji

To move a single Namutgaji to another manager, and leave Namu and both managers where they are,
uproot just that one on the old manager's machine:

```bash
namu uproot --namutgaji haiku-poet
```

The name can be short (`haiku-poet`) or full (`pi.haiku-poet`). The encrypted file holds:
- its definition: description, instructions, tools, and whether it was running
- its certificate and key
- its own database, its memory

Then, on the machine of the manager it should join:

```bash
namu replant pi.haiku-poet-202612121200.uproot
```

It joins that manager with the manager's prefix: `pi.haiku-poet` becomes `aws.haiku-poet`. A gori
name belongs to one certificate, so the new name gets a new certificate. Replant prints the commands
that register it on the gori server, and the sentence to tell Namu instead if Namu is a gori admin.

| Option | |
|---|---|
| `--name <name>` | Another name, such as `poet-two` (becomes `aws.poet-two`), or a full one with its own prefix. |
| `--keep-name` | Keep `pi.haiku-poet` and its certificate, so its gori registration still holds and there's nothing to register. Its name no longer says which manager runs it. |
| `--force` | Replace a database or certificate folder that's in the way. |

Replant checks first, and changes nothing if:
- the new manager already has a Namutgaji by that name
- the new manager's tool catalog lacks one of its tools; add the entry to `NAMUTGAJI_CATALOG`, then
  try again
- its database or certificate folder exists, unless you give `--force`

Neither manager's settings change. Afterwards:
- **Remove it from the old manager.** Ask Namu to have the old manager remove it. That deletes its
  definition and certificate there; its old database stays until you drop it. With `--keep-name`,
  do this before starting it on the new manager: with one certificate, each copy's connection to
  gori pushes the other's off.
- **If it was renamed,** unregister the old name on the gori server (`gori unregister pi.haiku-poet`),
  and tell Namu the new name, so its notes and scheduled tasks use it.
- **Start it.** If it was running, it starts the next time the new manager starts
  (`systemctl --user restart namu-manager`). Otherwise, ask Namu to have the manager spawn it.
