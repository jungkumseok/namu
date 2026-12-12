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
