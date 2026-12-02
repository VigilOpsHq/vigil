# VigilOps

**The ops engineer that lives on your server.**

VigilOps watches your containers, fixes what it safely can, and keeps database backups it has actually restored — on the one Docker server you already have. It runs a short allowlist on its own, asks before anything risky, and can undo what it did. Reach it from Telegram, or from Cursor and Claude Code.

Three jobs, one container: **keep it running**, **keep it recoverable**, **keep you in charge**.

[![VigilOps demo](https://img.youtube.com/vi/tz9k2Cawn-0/maxresdefault.jpg)](https://youtu.be/tz9k2Cawn-0)

🌐 **Website:** [vigilops.cloud](https://vigilops.cloud) · 📖 **Docs:** [vigilops.cloud/docs](https://vigilops.cloud/docs/) · 💳 **Plans:** [vigilops.cloud/pricing](https://vigilops.cloud/pricing/)

---

## What it does

- **Finds out why it broke:** when a container fails, Vigil investigates before anything else — the first error in its latest start, exit code and OOM kills, empty or changed files inside it, image built for the wrong CPU — and recognises the usual causes (broken Laravel cache, missing env var, database on `localhost`, Prisma engine, missing Next.js build, Windows line endings in a start script…). One alert that says what is wrong and how to fix it, and no restarts that can't help
- **Hands the fix to your coding agent:** every incident comes with a **Fix prompt** for Cursor or Claude Code — the diagnosis, errors and log with secrets removed — so the code gets fixed too, not just the server
- **Fixes the usual problems:** restarts stopped containers, clears old Docker images when the disk fills up, restarts apps whose health check fails
- **Backs up databases:** Postgres, MySQL/MariaDB and MongoDB, on a schedule, with copies off the server and restores that take a safety backup first
- **Proves the backup works:** `vigil restore test` loads it into a throwaway container and checks the tables and rows actually arrived
- **Notices a break-in:** every 5 minutes it looks inside each container for the signs a real one left on a watched server — a crypto-miner disguised as the kernel thread `[kswapd0]`, a program running from memory, a replaced crontab, programs dropped in `/tmp` or `/`, reverse shells, a web server downloading files. It keeps the evidence and sends one alert with **Quarantine** (stop it, keep it for inspection) and a **Fix prompt** for patching the app. `vigil security` or `/security` checks now
- **Reports every month:** on the 1st, a breakdown of the month before in Telegram — uptime and outages per site, container and proxy, backups done and failed, fixes run, alerts sent, deploys. `/report` shows the month so far
- **Has an undo:** `vigil undo` reverses the last deploy or restore
- **Runs from Telegram:** status, backups, restores, deploys and updates from your phone
- **Asks before anything risky:** only allowlisted commands run; anything uncertain comes to you with Approve / Deny buttons
- **Uses AI when the rules run out:** unusual problems go to the AI provider of your choice — OpenAI, DeepSeek, Groq, OpenRouter or a local model — for a diagnosis and proposed fix
- **Deploys with rollback:** pull, restart, health check, automatic rollback, triggered from CI or Telegram

Terraform and Ansible **build** your servers. VigilOps keeps them **running**.

## Install

On an Ubuntu or Debian server:

```bash
curl -fsSL https://vigilops.cloud/install.sh | sudo sh
sudo nano /opt/vigil/.env      # your Telegram bot token and chat ID; AI key optional
vigil start
```

Full steps, including creating the Telegram bot: [Install](https://vigilops.cloud/docs/install/).

## Quick tour

```bash
vigil status                                       # containers, disk, memory, health checks
vigil diagnose myapp                               # why is it failing?
vigil diagnose myapp --prompt                      # …as a prompt for your coding agent
vigil backup myapp-postgres                        # back up a database now
vigil backup schedule myapp-postgres daily 02:00   # and every night
vigil backups                                      # list backups
vigil restore <file>                               # restore (safety backup taken first)
vigil report last                                  # what happened last month
vigil security                                     # any sign of a break-in?
vigil update                                       # update VigilOps
```

The same things work from Telegram: `/status`, `/diagnose myapp`, `/incidents`, `/backup myapp-postgres`, `/backups`, `/restore <file>`, `/report`, `/security`, `/update`.

Several servers can share one Telegram chat: every message starts with the server's name (its hostname, or `VIGIL_SERVER_NAME` in `.env`). Each server still needs its own bot token, since Telegram lets only one copy poll a bot.

The security watch is on by default. Auto-quarantine lets it stop a container on its own — turn it on with `vigil security auto-quarantine on`, `/autoquarantine on`, or the switch on the VigilOps Cloud dashboard (the most recent change wins; `SECURITY_AUTO_QUARANTINE=true` in `.env` sets the default) — when the sign is unmistakable (a disguised process, a program running from memory, a miner); otherwise it asks. Details: [Noticing a break-in](https://vigilops.cloud/docs/guides/security/). Paths an app legitimately writes can be allowed with `SECURITY_IGNORE_PATHS=app:/data`, containers skipped with `SECURITY_IGNORE_CONTAINERS`. Seeing programs that run from memory needs `pid: host` in Vigil's `docker-compose.yml`, which the install script sets up; older installs get it by running the install script again.

## Use it from your editor

VigilOps ships an [MCP](https://modelcontextprotocol.io) server, so Claude Code, Cursor, VS Code and Claude Desktop can read your server's real state and act on it. Point your editor at your own server:

```bash
claude mcp add vigilops -- ssh root@my-server docker exec -i -e MCP_MODE=stdio vigil node dist/mcp/index.js
```

```
you:    the api is down, fix it

claude: [diagnose_container api]  restart loop: bootstrap/cache/config.php is 0 bytes
        → edits docker/start.sh to clear the cache before artisan runs
```

Sixteen tools: container state, logs, restarts, disk, memory, health checks, audit history, deploys, and incidents (`diagnose_container`, `list_incidents`, `get_fix_prompt`). What the assistant can *do* is bounded by the same command allowlist as everything else — anything outside it is refused, and risky actions still wait for your approval on Telegram.

Config for Cursor, VS Code and Claude Desktop is in [the guide](https://vigilops.cloud/docs/guides/mcp/).

## VigilOps Cloud (Pro and Team)

The self-hosted version is free and complete. [Pro and Team plans](https://vigilops.cloud/pricing/) add VigilOps Cloud:

- **Managed backup storage:** every backup is also stored by us (Pro 50 GB / 30 days, Team 250 GB / 90 days)
- **Dashboard** at [vigilops.cloud/app](https://vigilops.cloud/app/): every server and backup, with download
- **Alerts from outside your servers:** the official VigilOps bot tells you when a server goes offline or a scheduled backup doesn't arrive
- **Restore anywhere:** `vigil restore` downloads from the cloud, even onto a brand-new server
- **No Telegram setup needed:** your own bot becomes optional

Connect a server with one command, using a token from the dashboard:

```bash
curl -fsSL https://vigilops.cloud/install.sh | sudo sh -s -- --token vo_srv_...   # new server
vigil cloud connect vo_srv_...                                                    # existing server
```

Guide: [VigilOps Cloud](https://vigilops.cloud/docs/guides/cloud/).

## Documentation

| Getting started | Guides | Reference |
|---|---|---|
| [What is VigilOps?](https://vigilops.cloud/docs/) | [VigilOps Cloud](https://vigilops.cloud/docs/guides/cloud/) | [CLI commands](https://vigilops.cloud/docs/reference/cli/) |
| [Install](https://vigilops.cloud/docs/install/) | [Database backups](https://vigilops.cloud/docs/guides/backups/) | [Telegram commands](https://vigilops.cloud/docs/reference/telegram/) |
| [First steps](https://vigilops.cloud/docs/first-steps/) | [Restoring a backup](https://vigilops.cloud/docs/guides/restore/) | [Configuration (.env)](https://vigilops.cloud/docs/reference/configuration/) |
| | [Off-server backup storage](https://vigilops.cloud/docs/guides/offsite-storage/) | [Files and paths](https://vigilops.cloud/docs/reference/files/) |
| | [Auto-fixes, AI and approvals](https://vigilops.cloud/docs/guides/auto-fixes/) | |
| | [Deploying apps](https://vigilops.cloud/docs/guides/deploys/) | |
| | [Updating VigilOps](https://vigilops.cloud/docs/guides/updating/) | |
| | [AI agents (MCP)](https://vigilops.cloud/docs/guides/mcp/) | |

## Repository layout

| Path | What's there |
|---|---|
| `src/` | The agent: monitoring, rules, backups, Telegram bot, CLI, Cloud client |
| `install.sh`, `scripts/vigil` | The installer and the host `vigil` command |
| `website/` | vigilops.cloud: landing page, docs, dashboard, and the Cloudflare Worker behind VigilOps Cloud |

## Contributing

- [Developing locally](https://vigilops.cloud/docs/contributing/develop/)
- [Releasing a version](https://vigilops.cloud/docs/contributing/release/)
- [CONTRIBUTING.md](CONTRIBUTING.md)

Every push runs CI: type checks, builds, the Docker image, and an end-to-end test of VigilOps Cloud (`website/test/cloud-e2e.mjs`).

## License

| Part | License | What you may do |
|---|---|---|
| The agent: `src/`, `install.sh`, `scripts/` | [MIT](LICENSE) | Anything, including commercial use |
| The website and VigilOps Cloud: `website/` | [FSL-1.1-MIT](website/LICENSE.md) | Read it, run it yourself, change it, use it internally. You may **not** offer it to others as a competing product or service. Becomes MIT two years after each release |

In short: the software you install on your servers is free software, forever. The hosted service that VigilOps Cloud customers pay for is source-available rather than open source, so you can audit exactly what happens to your backups without anyone being able to resell it as their own service.

The code is open, the name isn't: "VigilOps" is a trademark, so a fork needs its own name. See [TRADEMARK.md](TRADEMARK.md) — it takes nothing away from the MIT licence.

Found a security problem? Please email security@vigilops.cloud rather than opening an issue. See [SECURITY.md](SECURITY.md).
