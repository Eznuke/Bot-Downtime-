<div align="center">

# 🛰️ Bot Monitor

**Know the moment your Discord bot goes down, and the moment it's back.**

[![Node.js](https://img.shields.io/badge/node-%3E%3D18-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![discord.js](https://img.shields.io/badge/discord.js-v14-5865F2?logo=discord&logoColor=white)](https://discord.js.org)
![Storage](https://img.shields.io/badge/storage-JSON-lightgrey)
[![top.gg](https://img.shields.io/badge/top.gg-Bot%20downtime-FF3366)](https://top.gg/bot/1059611765698203798)
[![Discord](https://img.shields.io/badge/support-Discord-5865F2?logo=discord&logoColor=white)](https://discord.gg/VhWpAvDsGE)

</div>

Bot Monitor watches other bots in your Discord server and sends an alert when one goes **offline** or comes back **online**, including how long it was up or down. It also tracks uptime, keeps a downtime history, and can post a live status panel.

**Add it to your server:** [invite link](https://discord.com/oauth2/authorize?client_id=1059611765698203798&permissions=84992&scope=bot%20applications.commands) · [top.gg page](https://top.gg/bot/1059611765698203798) · [support server](https://discord.gg/VhWpAvDsGE)

<div align="center">

<img src="docs/img/alerts.png" alt="Offline and online alerts" width="620">

<sub>Sample alerts in the exact format the bot posts. More in <code>docs/img</code>: <a href="docs/img/panel.png">status panel</a>, <a href="docs/img/report.png">weekly report</a>.</sub>

</div>

Single file, no database, no native dependencies. It runs fine on a small host or even Termux.

---

## ✨ Features

- 🔴 **Instant alerts** for offline and online events, with durations
- ⚡ **Real-time detection** via presence events, plus a 30-second re-check as backup
- 🧯 **Flap protection**: short reconnects (under 5s) are ignored
- 📊 **Uptime stats** for 24h, 7d and 30d, with incident counts
- 🕓 **Downtime history** with start times and durations
- 📌 **Live status panel** that edits itself every 60 seconds
- 📅 **Daily uptime report** at an hour you choose
- 🔔 **Alerting options**: role ping, DM alerts, repeat reminders while a bot is down
- 🪝 **Webhooks**: send alerts to up to 7 extra channels (even in other servers) without giving the bot access there
- 🛠️ **Maintenance mode** to pause alerts without losing tracking
- 🌐 **HTTP health check**: a bot counts as online only if its presence is online **and** its URL responds
- ⌨️ **Slash and prefix commands** (default prefix `?`, configurable per server)
- 🌍 **Multi-server**, up to 25 monitored bots per server

---

## 📦 Requirements

- Node.js **18 or newer**
- A Discord application with a bot token

---

## 🚀 Setup

### 1. Create the bot

1. Open the [Discord Developer Portal](https://discord.com/developers/applications) and create an application.
2. Go to **Bot** and enable these **Privileged Gateway Intents**:
   - **Presence Intent** (required to see online/offline)
   - **Server Members Intent**
   - **Message Content Intent** (required for prefix commands)
3. Copy the bot token.

### 2. Invite it

Use the OAuth2 URL generator with scopes `bot` and `applications.commands`, and these permissions:
View Channels, Send Messages, Embed Links, Read Message History. Add Manage Messages if you want the bot to replace old status panels.

> The bot must share a server with the bots you want to monitor.

### 3. Install and run

```bash
git clone https://github.com/<your-username>/<your-repo>.git
cd <your-repo>
npm install
cp .env.example .env     # then edit .env and set DISCORD_TOKEN
npm start
```

On Termux: `pkg install nodejs git`, then the same steps.

### 4. Configure in Discord

```
/monitor channel #alerts      choose where alerts go
/monitor add @YourBot         start monitoring
/monitor panel                optional live status board
```

---

## ⚙️ Environment variables

| Variable | Default | Description |
|---|---|---|
| `DISCORD_TOKEN` | none (required) | Bot token |
| `DEFAULT_PREFIX` | `?` | Default chat prefix (changeable per server) |
| `DEBOUNCE_MS` | `5000` | Ignore status flaps shorter than this |
| `SWEEP_MS` | `30000` | Interval for re-checks, health checks, reminders and reports |
| `PANEL_MS` | `60000` | Live panel refresh interval |
| `REPORT_TZ_OFFSET` | `7` | Hours from UTC used for the daily report (7 = WIB) |
| `HTTP_TIMEOUT_MS` | `8000` | Timeout for HTTP health checks |
| `OWNER_ID` | application owner | Optional. Discord user ID(s), comma separated, allowed to use the owner commands |
| `TOPGG_TOKEN` | empty | Optional. Posts the server count to top.gg every 30 minutes |
| `SUPPORT_URL` | `https://discord.gg/VhWpAvDsGE` | Support server link shown in help, about and invite. Set only to override |
| `MAINTENANCE_MESSAGE` | built-in text | Only for `maintenance.js`: custom notice text |

---

## ⌨️ Commands

Use `/monitor <command>` or the prefix form, for example `?add @Bot`. `?monitor add @Bot` works too. Mention the bot alone to see the current prefix.

Management commands need the **Manage Server** permission.

| Command | Description |
|---|---|
| `add @bot` | Start monitoring a bot |
| `remove @bot` | Stop monitoring a bot |
| `channel #channel` | Set the alert channel |
| `role @role` | Role to ping when a bot goes offline (no argument clears it) |
| `reminder <minutes>` | Repeat the alert while a bot stays offline (5-1440, 0 = off) |
| `dm` | Toggle DM alerts for yourself (max 10 people per server) |
| `webhook add <url>` / `remove <n>` / `list` | Also send alerts and the daily report to Discord webhooks (up to 7, any channel or server) |
| `url @bot <url>` | Set an HTTP health check (no URL clears it) |
| `report <hour\|off>` | Daily uptime report (0-23, or `off`) |
| `prefix <new>` | Show or change the chat prefix (1-5 characters) |
| `list` | Status of all monitored bots |
| `stats @bot` | Uptime 24h / 7d / 30d, incidents, last online/offline |
| `history @bot` | Last 10 downtime incidents |
| `panel [#channel]` | Post a self-updating status panel |
| `pause @bot [minutes]` / `resume @bot` | Maintenance mode on or off. With minutes it ends by itself (1-10080) and warns if the bot is still down |
| `confirm <1-5>` | Checks in a row before an offline alert (1 = off). Cuts false alerts from short reconnects |
| `escalate <minutes\|off> [@role]` | If a bot is still offline after N minutes, post one louder alert pinging the escalation role (default: the alert role) |
| `schedule @bot <HH:MM> <minutes>` | Daily maintenance window for one bot, no alerts during it (`schedule @bot off` clears) |
| `group add\|remove <name> @bot`, `group pause\|resume\|delete <name>`, `group list` | Bot groups (max 10): pause or resume several bots at once |
| `weekly <mon-sun\|off>` | Weekly report (uptime, incidents, longest incident, most incidents) at the daily report hour (09:00 if off) |
| `export [@bot]` | Downtime history as a CSV file |
| `lang <en\|id>` | Language of alerts, panel and reports (command replies stay English) |
| `check` | Diagnose missing alerts: channel permissions, last failed alert, and what the bot sees for each monitored bot |
| `test` | Send a sample alert; reports the real error if the channel rejects it |
| `ping` | Bot latency |
| `help` | Command list |

Prefix aliases: `watch`, `rm` / `delete`, `ls` / `status`, `info`, `log`, `remind`, `health`, `daily`, `h`.

### Automatic behaviour
- **Gap detection**: the bot saves a heartbeat. If it was down for more than ~2 minutes (crash, host off), that period is marked unknown and excluded from uptime.
- **Flapping**: 5 offline events within 1 hour sends one "unstable" notice and mutes single alerts; one closing notice with the final state follows after 15 quiet minutes.
- **Buttons** on offline alerts: *Pause 1h* and *Check now* (need Manage Server).
- Slash form: `confirm`, `escalate`, `weekly` and `lang` live under `/monitor settings` (Discord allows 25 subcommands).

### Public commands

Open to everyone, no permissions needed: `/help`, `/invite`, `/vote`, `/about`, `/privacy` (and `?help`, `?invite`, `?vote`, `?about`, `?privacy`).

### Owner commands

Prefix only and hidden from `help`. Only the bot owner (the application owner, or the IDs in `OWNER_ID`) can use them, everyone else is ignored. Answers arrive by DM.

| Command | Description |
|---|---|
| `servers [page]` | List every server the bot is in: name, ID, members, monitored bots, join time |
| `serverinvite <number or id>` | Create a 1-hour, single-use invite to that server (needs the Create Invite permission there) |

The owner also gets a DM when the bot is added to or removed from a server, and when alerts fail to post in a server (at most every 6 hours per server).

---

## 🔍 How it works

- The bot listens for presence updates of the monitored bots and also re-checks every `SWEEP_MS`.
- A state change is only confirmed if it lasts longer than `DEBOUNCE_MS`, which avoids alert spam during quick reconnects.
- With a health URL set, the effective state is **online only when presence is online and the URL answers with a status below 500**.
- Uptime is calculated only from the time since monitoring started, not from before.

---

## 🗂️ Data and privacy

State is stored in a local `data.json`, created next to `index.js`:

- per server: alert channel and role IDs, prefix, report settings
- per monitored bot: its ID, online/offline history (last 500 changes), optional health URL
- IDs of people who enabled DM alerts
- webhook URLs you add (secrets: never displayed, and never committed if you keep `data.json` out of git)

Message content is not stored. Writes are atomic and flushed on shutdown, and an unreadable file is kept as `data.json.corrupt-*` instead of being overwritten. Kicking the bot from a server deletes that server's data. Keep `data.json` between restarts to preserve history, and **never commit it or `.env`** (see `.gitignore` below).

---

## 🧩 Hosting notes

- Works on any Node host, including free panels and Termux. Make sure the start command is `node index.js` (or `npm start`).
- On startup the bot clears old global slash commands and registers its commands per server, so new commands appear immediately.
- Hosts that deploy from GitHub overwrite local edits on each deploy, so change the code in the repository.

---

## 🛠️ Troubleshooting

| Problem | Fix |
|---|---|
| Bot never detects offline/online | Enable **Presence Intent** and **Server Members Intent**, and make sure both bots share a server |
| Prefix commands do nothing | Enable **Message Content Intent** |
| No alerts arrive | Run `/monitor check`. It shows missing channel permissions (View Channel, Send Messages, Embed Links), a paused bot, a bot that is not in the server, and the last failed alert |
| `DISCORD_TOKEN is not set` | Create `.env` from `.env.example` and fill in the token |
| DM alerts fail | Allow DMs from server members, then run `dm` again |
| Slash commands missing | Restart the bot; commands are registered on startup. Reload Discord if it still shows old ones |

---

## 🚧 Maintenance mode

`maintenance.js` is a tiny stand-in bot for when the main bot is closed (e.g. during a rework).
- Switch on: set the startup variable `JS_FILE` to `maintenance.js` (or run `node maintenance.js`) and restart.
- Switch off: set `JS_FILE` back to `index.js` and restart.
- While on: monitoring and alerts are **paused**, status panels are replaced with a maintenance notice, every command replies with that notice, `data.json` is never written.
- Optional env: `MAINTENANCE_MESSAGE` overrides the notice text.

## 🌐 Website

A static one-file website lives in `docs/index.html`. To host it free on GitHub Pages: **Settings → Pages → Deploy from a branch → `main` / `docs`**. Vercel and Netlify work too (set the output folder to `docs`). Edit the `CONFIG` block near the end of the file to change links, or set `githubUrl` to show a GitHub button.

## 💬 Support

Questions, bugs or ideas? Join the [support server](https://discord.gg/VhWpAvDsGE).

---

## 📄 Files

```
index.js         the whole bot
maintenance.js   stand-in bot for maintenance mode
package.json     dependencies and start script
.env.example     configuration template
docs/index.html  the website (GitHub Pages ready)
data.json        created at runtime (do not commit)
```

---

<div align="center">

Made with discord.js v14 • If this saved you from an unnoticed outage, consider giving the repo a ⭐

</div>
