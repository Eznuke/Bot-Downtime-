// Bot Monitor Status — detects when other Discord bots go online/offline
// Stack: Node.js 18+, discord.js v14. Storage: JSON file (no native deps, Termux-friendly).
// Supports both slash commands (/monitor ...) and prefix commands (default "?").
try { require('dotenv').config(); } catch (_) { /* dotenv is optional */ }

const fs = require('fs');
const path = require('path');
const {
  Client,
  GatewayIntentBits,
  Partials,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  AttachmentBuilder,
  SlashCommandBuilder,
  PermissionFlagsBits,
  ChannelType,
  Events,
} = require('discord.js');

const TOKEN = process.env.DISCORD_TOKEN;
const DEFAULT_PREFIX = process.env.DEFAULT_PREFIX || '?';
const DEBOUNCE_MS = Number(process.env.DEBOUNCE_MS || 5000);   // ignore very short flaps
const SWEEP_MS = Number(process.env.SWEEP_MS || 30000);        // fallback re-check + reminders
const PANEL_MS = Number(process.env.PANEL_MS || 60000);        // live panel refresh
const REPORT_TZ_OFFSET = Number(process.env.REPORT_TZ_OFFSET ?? 7);       // hours from UTC for the daily report (7 = WIB)
const HTTP_TIMEOUT_MS = Number(process.env.HTTP_TIMEOUT_MS || 8000);        // timeout for HTTP health checks
const SUPPORT_URL = process.env.SUPPORT_URL || 'https://discord.gg/VhWpAvDsGE'; // support server invite (override with SUPPORT_URL)
const TOPGG_TOKEN = process.env.TOPGG_TOKEN || '';             // optional: post server count to top.gg
const MAX_DM_USERS = 10;
const MAX_WEBHOOKS = 7;
const WEBHOOK_RE = /^https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/[\w-]+$/;
const MAX_BOTS = 25;
const MAX_LOG = 500;
const MAX_GROUPS = 10;
const FLAP_COUNT = 5;          // offline events within FLAP_WINDOW_MS = unstable
const FLAP_WINDOW_MS = 3600000;
const FLAP_QUIET_MIN = 15;     // minutes without changes before a flapping bot counts as settled
const GAP_MS = Math.max(120000, SWEEP_MS * 4); // longer silence than this = the monitor itself was down
const DATA_FILE = path.join(__dirname, 'data.json');

if (!TOKEN) {
  console.error('DISCORD_TOKEN is not set (environment variable).');
  process.exit(1);
}

// ---------- Storage ----------
let db = { guilds: {} };
try {
  if (fs.existsSync(DATA_FILE)) db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
} catch (e) {
  // keep the unreadable file so history can be recovered by hand instead of being overwritten
  try { fs.copyFileSync(DATA_FILE, `${DATA_FILE}.corrupt-${Date.now()}`); } catch (_) { /* ignore */ }
  console.error('Could not read data.json, starting empty (old file kept as .corrupt-*):', e.message);
}
if (!db.guilds) db.guilds = {};
if (!db.meta) db.meta = {};
let saveTimer = null;
// Write to a temp file then rename, so a crash mid-write cannot leave a half-written data.json.
function saveNow() {
  clearTimeout(saveTimer);
  try {
    fs.writeFileSync(`${DATA_FILE}.tmp`, JSON.stringify(db, null, 2));
    fs.renameSync(`${DATA_FILE}.tmp`, DATA_FILE);
  } catch (e) { console.error('Could not save data.json:', e.message); }
}
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 300);
}
function g(guildId) {
  if (!db.guilds[guildId]) db.guilds[guildId] = { channelId: null, roleId: null, panel: null, bots: {} };
  const cfg = db.guilds[guildId];
  if (cfg.roleId === undefined) cfg.roleId = null;
  if (cfg.panel === undefined) cfg.panel = null;
  if (cfg.prefix === undefined) cfg.prefix = null;
  if (cfg.reminderMin === undefined) cfg.reminderMin = 0;
  if (!Array.isArray(cfg.dmUsers)) cfg.dmUsers = [];
  if (!Array.isArray(cfg.webhooks)) cfg.webhooks = [];
  if (cfg.reportHour === undefined) cfg.reportHour = null;
  if (cfg.lastReportDay === undefined) cfg.lastReportDay = null;
  if (!cfg.confirm) cfg.confirm = 1;               // consecutive checks before an offline alert (1 = off)
  if (!cfg.escalateMin) cfg.escalateMin = 0;       // minutes offline before escalating (0 = off)
  if (cfg.escalateRoleId === undefined) cfg.escalateRoleId = null;
  if (cfg.weeklyDay === undefined) cfg.weeklyDay = null; // 0-6 (Sun-Sat), null = off
  if (cfg.lastWeeklyKey === undefined) cfg.lastWeeklyKey = null;
  if (!cfg.lang) cfg.lang = 'en';
  if (!cfg.groups || typeof cfg.groups !== 'object') cfg.groups = {};
  return cfg;
}
const prefixOf = (guildId) => (db.guilds[guildId] && db.guilds[guildId].prefix) || DEFAULT_PREFIX;

// ---------- Helpers ----------
function toState(presence) {
  const s = presence && presence.status;
  return s && s !== 'offline' && s !== 'invisible' ? 'online' : 'offline';
}
function fmtDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const parts = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  if (!d && !h) parts.push(`${sec}s`);
  return parts.join(' ');
}
const ts = (ms) => `<t:${Math.floor(ms / 1000)}:F> (<t:${Math.floor(ms / 1000)}:R>)`;
const rel = (ms) => `<t:${Math.floor(ms / 1000)}:R>`;
const icon = (s) => (s === 'online' ? '🟢' : s === 'offline' ? '🔴' : '⚪');

// Scheduled daily maintenance window per bot: rec.maint = { h, m, dur } in the report time zone.
function inMaint(rec, now = Date.now()) {
  const w = rec.maint;
  if (!w) return false;
  const mins = (((Math.floor(now / 60000) + REPORT_TZ_OFFSET * 60) % 1440) + 1440) % 1440;
  const start = w.h * 60 + w.m;
  const end = start + w.dur;
  return end <= 1440 ? mins >= start && mins < end : mins >= start || mins < end - 1440;
}
const isPaused = (rec) => !!rec.paused || inMaint(rec);

// Alerts, panel and reports follow the server language; command replies stay English.
const STR = {
  en: {
    off: (n) => `🔴 ${n} is OFFLINE`, offDesc: (b) => `<@${b}> just went **down**.`, wasOn: 'Was online for', wentDown: 'Went down at',
    on: (n) => `🟢 ${n} is ONLINE`, onDesc: (b) => `<@${b}> is **back up**.`, wasDown: 'Was down for', backAt: 'Back online at',
    still: (n) => `🟠 ${n} is still OFFLINE`, stillDesc: (b, d) => `<@${b}> has been **down for ${d}**.`, downSince: 'Down since',
    esc: (n, m) => `🚨 ${n} is STILL OFFLINE (${m} min)`, escDesc: (b, d) => `<@${b}> has been down for **${d}** and is not back yet.`,
    flap: (n) => `⚠️ ${n} is unstable`,
    flapDesc: (b, c) => `<@${b}> went offline **${c} times** in the last hour. Single alerts are muted until it has been quiet for ${FLAP_QUIET_MIN} min.`,
    stable: (n, s) => `${s === 'online' ? '🟢' : '🔴'} ${n} settled: ${s.toUpperCase()}`,
    stableDesc: (b, s, d) => `<@${b}> stopped flapping and is now **${s}** (${d}).`,
    paused: 'paused', since: 'since', up24: '24h uptime', panel: 'Bot Status Panel', none: 'No bots are being monitored yet.',
    panelFoot: (o, t, sec) => `${o}/${t} online • refreshes every ${sec}s`,
    daily: 'Daily uptime report', last24: 'Last 24 hours', weekly: 'Weekly uptime report', last7: 'Last 7 days',
    rep: (u, i, d) => `uptime **${u}** • incidents **${i}** • downtime **${d}**`,
    longest: 'Longest incident', most: 'Most incidents', noInc: 'none',
  },
  id: {
    off: (n) => `🔴 ${n} OFFLINE`, offDesc: (b) => `<@${b}> baru saja **mati**.`, wasOn: 'Sebelumnya online selama', wentDown: 'Mati pada',
    on: (n) => `🟢 ${n} ONLINE`, onDesc: (b) => `<@${b}> sudah **hidup lagi**.`, wasDown: 'Sebelumnya mati selama', backAt: 'Online lagi pada',
    still: (n) => `🟠 ${n} masih OFFLINE`, stillDesc: (b, d) => `<@${b}> sudah **mati selama ${d}**.`, downSince: 'Mati sejak',
    esc: (n, m) => `🚨 ${n} MASIH OFFLINE (${m} menit)`, escDesc: (b, d) => `<@${b}> sudah mati **${d}** dan belum kembali.`,
    flap: (n) => `⚠️ ${n} tidak stabil`,
    flapDesc: (b, c) => `<@${b}> mati **${c} kali** dalam 1 jam terakhir. Alert satuan dimatikan sampai tenang selama ${FLAP_QUIET_MIN} menit.`,
    stable: (n, s) => `${s === 'online' ? '🟢' : '🔴'} ${n} sudah stabil: ${s.toUpperCase()}`,
    stableDesc: (b, s, d) => `<@${b}> berhenti naik-turun dan sekarang **${s}** (${d}).`,
    paused: 'dijeda', since: 'sejak', up24: 'uptime 24 jam', panel: 'Panel Status Bot', none: 'Belum ada bot yang dimonitor.',
    panelFoot: (o, t, sec) => `${o}/${t} online • diperbarui tiap ${sec} dtk`,
    daily: 'Laporan uptime harian', last24: '24 jam terakhir', weekly: 'Laporan uptime mingguan', last7: '7 hari terakhir',
    rep: (u, i, d) => `uptime **${u}** • insiden **${i}** • downtime **${d}**`,
    longest: 'Insiden terpanjang', most: 'Insiden terbanyak', noInc: 'tidak ada',
  },
};
const T = (cfg) => STR[cfg && cfg.lang === 'id' ? 'id' : 'en'];

// Presence + optional HTTP health check combine into one effective state:
// a bot with a health URL counts as online only if presence is online AND the URL responds.
function effective(rec, presenceState) {
  return rec && rec.url && rec.httpUp === false ? 'offline' : presenceState;
}
async function checkUrl(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), HTTP_TIMEOUT_MS);
  try {
    const res = await fetch(url, { method: 'GET', signal: ctl.signal, redirect: 'follow' });
    return res.status < 500;
  } catch (_) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// Append a state change to the history log (seeds old records that have no log yet)
function pushLog(rec, status, t) {
  rec.log = rec.log || [];
  if (!rec.log.length && rec.status && rec.status !== 'unknown' && rec.since) {
    rec.log.push({ s: rec.status, t: rec.since });
  }
  rec.log.push({ s: status, t });
  if (rec.log.length > MAX_LOG) rec.log.splice(0, rec.log.length - MAX_LOG);
}

// Uptime percentage over a window, based only on the time we have actually tracked
function calcUptime(rec, windowMs, now = Date.now()) {
  const log = rec.log || [];
  if (!log.length) return null;
  const start = Math.max(now - windowMs, log[0].t);
  let total = 0;
  let online = 0;
  for (let i = 0; i < log.length; i++) {
    const segEnd = i + 1 < log.length ? log[i + 1].t : now;
    if (segEnd <= start) continue;
    if (log[i].s === 'unknown') continue; // the monitor itself was down: not counted either way
    const len = segEnd - Math.max(log[i].t, start);
    total += len;
    if (log[i].s === 'online') online += len;
  }
  if (total <= 0) return null;
  return { pct: (online / total) * 100, tracked: total };
}
function fmtUptime(rec, windowMs) {
  const u = calcUptime(rec, windowMs);
  return u ? `${u.pct.toFixed(2)}%` : 'n/a';
}
function downtimeMs(rec, windowMs) {
  const u = calcUptime(rec, windowMs);
  return u ? Math.round(u.tracked * (1 - u.pct / 100)) : 0;
}

// Offline periods, newest first
function incidents(rec) {
  const log = (rec.log || []).filter((e) => e.s !== 'unknown');
  const out = [];
  for (let i = 0; i < log.length; i++) {
    if (log[i].s !== 'offline' || (i > 0 && log[i - 1].s === 'offline')) continue;
    let j = i + 1;
    while (j < log.length && log[j].s !== 'online') j++;
    out.push({ start: log[i].t, end: j < log.length ? log[j].t : null });
  }
  return out.reverse();
}

// ---------- Client ----------
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,    // privileged
    GatewayIntentBits.GuildPresences,  // privileged — required to see online/offline
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,  // privileged — required for prefix commands
  ],
  partials: [Partials.GuildMember],
});

// ---------- Live status panel ----------
function buildPanelEmbed(guild) {
  const cfg = g(guild.id);
  const L = T(cfg);
  const ids = Object.keys(cfg.bots);
  const lines = ids.map((id) => {
    const r = cfg.bots[id];
    const state = isPaused(r) ? `⏸️ ${L.paused}` : `${icon(r.status)} ${r.status}`;
    return `${state} — <@${id}>\n└ ${L.since} ${rel(r.since || Date.now())} • ${L.up24} **${fmtUptime(r, 86400000)}**`;
  });
  const online = ids.filter((id) => cfg.bots[id].status === 'online').length;
  return new EmbedBuilder()
    .setColor(online === ids.length && ids.length ? 0x2ecc71 : ids.length ? 0xe67e22 : 0x95a5a6)
    .setTitle(L.panel)
    .setDescription(lines.length ? lines.join('\n\n') : L.none)
    .setFooter({ text: L.panelFoot(online, ids.length, Math.round(PANEL_MS / 1000)) })
    .setTimestamp();
}

async function updatePanel(guild) {
  const cfg = g(guild.id);
  if (!cfg.panel) return;
  try {
    const ch = await guild.channels.fetch(cfg.panel.channelId).catch(() => null);
    const msg = ch && (await ch.messages.fetch(cfg.panel.messageId).catch(() => null));
    if (!msg) { cfg.panel = null; save(); return; }
    await msg.edit({ embeds: [buildPanelEmbed(guild)] });
  } catch (e) {
    console.error('Panel update failed:', e.message);
  }
}

// ---------- Core: state change + notification ----------
const pending = new Map(); // "guildId:botId" -> { status, timer }

function report(guild, botId, status) {
  const cfg = g(guild.id);
  const rec = cfg.bots[botId];
  if (!rec) return;
  const key = `${guild.id}:${botId}`;
  const p = pending.get(key);

  if (rec.status === status) {
    if (p) { clearTimeout(p.timer); pending.delete(key); }
    return;
  }
  if (p && p.status === status) return;
  if (p) clearTimeout(p.timer);

  // "confirm N": the bot must stay offline for N sweeps in a row before anything is announced
  const delay = status === 'offline' && cfg.confirm > 1 ? DEBOUNCE_MS + (cfg.confirm - 1) * SWEEP_MS : DEBOUNCE_MS;
  const timer = setTimeout(() => {
    pending.delete(key);
    commit(guild, botId, status).catch((e) => console.error('commit error:', e.message));
  }, delay);
  pending.set(key, { status, timer });
}

async function buildNotice(botId, status, durationMs, now, kind, L = STR.en, extra) {
  const user = await client.users.fetch(botId).catch(() => null);
  const name = user ? user.username : botId;
  const embed = new EmbedBuilder().setTimestamp(now);
  if (user) embed.setThumbnail(user.displayAvatarURL());
  if (kind === 'reminder') {
    embed.setColor(0xe67e22).setTitle(L.still(name)).setDescription(L.stillDesc(botId, fmtDuration(durationMs)))
      .addFields({ name: L.downSince, value: ts(now - durationMs) });
  } else if (kind === 'escalation') {
    embed.setColor(0x992d22).setTitle(L.esc(name, extra)).setDescription(L.escDesc(botId, fmtDuration(durationMs)))
      .addFields({ name: L.downSince, value: ts(now - durationMs) });
  } else if (kind === 'flap') {
    embed.setColor(0xf1c40f).setTitle(L.flap(name)).setDescription(L.flapDesc(botId, extra));
  } else if (kind === 'stable') {
    embed.setColor(status === 'online' ? 0x2ecc71 : 0xe74c3c).setTitle(L.stable(name, status))
      .setDescription(L.stableDesc(botId, status, fmtDuration(durationMs)));
  } else if (status === 'offline') {
    embed.setColor(0xe74c3c).setTitle(L.off(name)).setDescription(L.offDesc(botId))
      .addFields({ name: L.wasOn, value: fmtDuration(durationMs), inline: true }, { name: L.wentDown, value: ts(now) });
  } else {
    embed.setColor(0x2ecc71).setTitle(L.on(name)).setDescription(L.onDesc(botId))
      .addFields({ name: L.wasDown, value: fmtDuration(durationMs), inline: true }, { name: L.backAt, value: ts(now) });
  }
  return embed;
}

// Post embeds to every saved webhook; a 404 means the webhook was deleted, so drop it.
async function postWebhooks(cfg, embeds) {
  const dead = [];
  await Promise.all((cfg.webhooks || []).map(async (w) => {
    try {
      const res = await fetch(w.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: client.user.username,
          avatar_url: client.user.displayAvatarURL(),
          embeds: embeds.map((e) => e.toJSON()),
          allowed_mentions: { parse: [] },
        }),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      if (res.status === 404) dead.push(w.url);
      else if (!res.ok) console.error('Webhook failed:', res.status);
    } catch (e) {
      console.error('Webhook error:', e.message);
    }
  }));
  if (dead.length) {
    cfg.webhooks = cfg.webhooks.filter((w) => !dead.includes(w.url));
    save();
  }
}

// Failed alert posts used to be invisible. Remember the reason so `check` and `test` can show it,
// and tell the bot owner (at most every 6 hours per server).
function alertFailed(guild, cfg, msg) {
  const prev = cfg.lastAlertError;
  const at = Date.now();
  const notify = !prev || at - (prev.notifiedAt || 0) > 6 * 3600000;
  cfg.lastAlertError = { at, msg, notifiedAt: notify ? at : prev.notifiedAt };
  save();
  if (notify) notifyOwners(`⚠️ Alerts are failing in **${guild.name}** (\`${guild.id}\`): ${msg}`);
}

async function sendNotice(guild, cfg, botId, status, durationMs, now, opts = {}) {
  const { kind = 'change', ping = true, dm = true, buttons = true, roleId = null, extra } = opts;
  const embed = await buildNotice(botId, status, durationMs, now, kind, T(cfg), extra);
  if (dm && cfg.dmUsers && cfg.dmUsers.length) {
    const dmEmbed = EmbedBuilder.from(embed).setFooter({ text: guild.name });
    for (const uid of cfg.dmUsers) {
      client.users.fetch(uid).then((u) => u.send({ embeds: [dmEmbed] })).catch(() => {});
    }
  }
  const hooks = postWebhooks(cfg, [embed]);
  const channel = cfg.channelId && (await guild.channels.fetch(cfg.channelId).catch(() => null));
  if (!channel || !channel.isTextBased()) {
    if (cfg.channelId) alertFailed(guild, cfg, 'I cannot see the alert channel (it was deleted, or I lack View Channel).');
    await hooks;
    return (cfg.webhooks || []).length > 0;
  }
  const pingRole = roleId || cfg.roleId;
  const doPing = ping && status === 'offline' && kind !== 'flap' && pingRole;
  const row = buttons && status === 'offline' ? [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`pause:${botId}`).setLabel('Pause 1h').setEmoji('⏸️').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`check:${botId}`).setLabel('Check now').setEmoji('🔄').setStyle(ButtonStyle.Primary),
  )] : [];
  await channel
    .send({
      content: doPing ? `<@&${pingRole}>` : undefined,
      embeds: [embed],
      components: row,
      allowedMentions: { roles: doPing ? [pingRole] : [] },
    })
    .then(() => { if (cfg.lastAlertError) { cfg.lastAlertError = null; save(); } })
    .catch((e) => { console.error('Could not send notice:', e.message); alertFailed(guild, cfg, e.message); });
  await hooks;
  return true;
}

async function commit(guild, botId, status) {
  const cfg = g(guild.id);
  const rec = cfg.bots[botId];
  if (!rec || rec.status === status) return;

  const now = Date.now();
  const prev = rec.status;
  const prevSince = rec.since || now;
  pushLog(rec, status, now);
  rec.status = status;
  rec.since = now;
  rec.lastReminder = null;
  rec.escalated = false;
  if (status === 'offline') rec.lastOffline = now;
  if (status === 'online') rec.lastOnline = now;
  save();

  updatePanel(guild);

  // First detection or maintenance mode: record only, no notification
  if (prev === 'unknown' || isPaused(rec)) return;
  if (rec.flapping) return; // already announced as unstable; the sweep reports once it settles
  const offs = (rec.log || []).filter((e) => e.s === 'offline' && e.t > now - FLAP_WINDOW_MS).length;
  if (offs >= FLAP_COUNT) {
    rec.flapping = true;
    save();
    return sendNotice(guild, cfg, botId, status, now - prevSince, now, { kind: 'flap', extra: offs });
  }
  await sendNotice(guild, cfg, botId, status, now - prevSince, now);
}

// Repeat an alert while a bot stays offline (per-server interval, 0 = off)
async function checkReminders(guild) {
  const cfg = db.guilds[guild.id];
  if (!cfg || !cfg.reminderMin) return;
  const now = Date.now();
  for (const [id, rec] of Object.entries(cfg.bots)) {
    if (rec.status !== 'offline' || isPaused(rec) || rec.flapping) continue;
    const last = rec.lastReminder || rec.since || now;
    if (now - last < cfg.reminderMin * 60000) continue;
    rec.lastReminder = now;
    save();
    await sendNotice(guild, cfg, id, 'offline', now - (rec.since || now), now, { kind: 'reminder' });
  }
}

// Still offline after N minutes: one louder alert, pinging the escalation role (falls back to the alert role)
async function checkEscalations(guild) {
  const cfg = db.guilds[guild.id];
  if (!cfg || !cfg.escalateMin) return;
  const now = Date.now();
  for (const [id, rec] of Object.entries(cfg.bots)) {
    if (rec.status !== 'offline' || isPaused(rec) || rec.flapping || rec.escalated) continue;
    if (now - (rec.since || now) < cfg.escalateMin * 60000) continue;
    rec.escalated = true;
    save();
    await sendNotice(guild, cfg, id, 'offline', now - (rec.since || now), now,
      { kind: 'escalation', extra: cfg.escalateMin, roleId: cfg.escalateRoleId });
  }
}

// A flapping bot that has been quiet for a while gets one closing notice with its final state
async function checkFlapEnd(guild) {
  const cfg = db.guilds[guild.id];
  if (!cfg) return;
  const now = Date.now();
  for (const [id, rec] of Object.entries(cfg.bots)) {
    if (!rec.flapping) continue;
    const last = (rec.log && rec.log.length && rec.log[rec.log.length - 1].t) || 0;
    if (now - last < FLAP_QUIET_MIN * 60000) continue;
    rec.flapping = false;
    rec.lastReminder = null;
    save();
    if (!isPaused(rec)) await sendNotice(guild, cfg, id, rec.status, now - (rec.since || now), now, { kind: 'stable' });
  }
}

// ---------- Initial sync & periodic sweep ----------
// Heartbeat: remember when the monitor was last alive, so a long silence (crash, host down) can be marked as a gap
function beat() {
  db.meta.lastBeat = Date.now();
  save();
}
function markGap(from, to) {
  for (const cfg of Object.values(db.guilds)) {
    for (const rec of Object.values(cfg.bots || {})) {
      const start = Math.max(from, rec.since || 0);
      if (!rec.status || rec.status === 'unknown' || start >= to) continue;
      rec.flapping = false; // history across the gap is unknown, so judge stability afresh
      pushLog(rec, 'unknown', start);
      pushLog(rec, rec.status, to); // same state as before; the sync below logs a change if there was one
    }
  }
  console.log(`Monitor was down for ${fmtDuration(to - from)}: marked as a gap, not counted in uptime`);
}

async function syncGuild(guild) {
  const cfg = g(guild.id);
  const ids = Object.keys(cfg.bots);
  if (!ids.length) return;
  try { await guild.members.fetch({ user: ids, withPresences: true }); } catch (_) { /* ignore */ }
  for (const id of ids) {
    const member = guild.members.cache.get(id);
    report(guild, id, effective(cfg.bots[id], member ? toState(member.presence) : 'offline'));
  }
}

// Post a report embed to the alert channel and every webhook
async function postReport(guild, cfg, embed) {
  const channel = cfg.channelId && (await guild.channels.fetch(cfg.channelId).catch(() => null));
  const hasChannel = channel && channel.isTextBased();
  if (!hasChannel && !(cfg.webhooks || []).length) return;
  const hooks = postWebhooks(cfg, [embed]);
  if (hasChannel) await channel.send({ embeds: [embed] }).catch((e) => console.error('Could not send report:', e.message));
  await hooks;
}

function reportEmbed(cfg, windowMs, title, footer, now) {
  const L = T(cfg);
  const ids = Object.keys(cfg.bots);
  const lines = ids.map((id) => {
    const r = cfg.bots[id];
    const inc = incidents(r).filter((x) => x.start >= now - windowMs).length;
    return `${icon(r.status)} <@${id}>\n└ ${L.rep(fmtUptime(r, windowMs), inc, fmtDuration(downtimeMs(r, windowMs)))}`;
  });
  const embed = new EmbedBuilder().setColor(0x5865f2).setTitle(title).setDescription(lines.join('\n\n')).setFooter({ text: footer }).setTimestamp(now);
  if (windowMs > 86400000) {
    let longest = null;
    let most = null;
    for (const id of ids) {
      const list = incidents(cfg.bots[id]).filter((x) => x.start >= now - windowMs);
      for (const x of list) {
        const d = (x.end || now) - x.start;
        if (!longest || d > longest.d) longest = { id, d };
      }
      if (list.length && (!most || list.length > most.n)) most = { id, n: list.length };
    }
    embed.addFields(
      { name: L.longest, value: longest ? `<@${longest.id}> — ${fmtDuration(longest.d)}` : L.noInc, inline: true },
      { name: L.most, value: most ? `<@${most.id}> — ${most.n}` : L.noInc, inline: true },
    );
  }
  return embed;
}

// Daily uptime summary, posted once at the configured hour
async function checkDailyReport(guild) {
  const cfg = db.guilds[guild.id];
  if (!cfg || cfg.reportHour === null || cfg.reportHour === undefined) return;
  const local = new Date(Date.now() + REPORT_TZ_OFFSET * 3600000);
  const dayKey = local.toISOString().slice(0, 10);
  if (local.getUTCHours() !== cfg.reportHour || cfg.lastReportDay === dayKey) return;
  if (!Object.keys(cfg.bots).length) return;
  cfg.lastReportDay = dayKey;
  save();
  const L = T(cfg);
  await postReport(guild, cfg, reportEmbed(cfg, 86400000, L.daily, L.last24, Date.now()));
}

// Weekly summary on the chosen weekday, at the daily report hour (09:00 if that is off)
async function checkWeeklyReport(guild) {
  const cfg = db.guilds[guild.id];
  if (!cfg || cfg.weeklyDay === null || cfg.weeklyDay === undefined) return;
  const local = new Date(Date.now() + REPORT_TZ_OFFSET * 3600000);
  const dayKey = local.toISOString().slice(0, 10);
  const hour = cfg.reportHour === null || cfg.reportHour === undefined ? 9 : cfg.reportHour;
  if (local.getUTCDay() !== cfg.weeklyDay || local.getUTCHours() !== hour || cfg.lastWeeklyKey === dayKey) return;
  if (!Object.keys(cfg.bots).length) return;
  cfg.lastWeeklyKey = dayKey;
  save();
  const L = T(cfg);
  await postReport(guild, cfg, reportEmbed(cfg, 7 * 86400000, L.weekly, L.last7, Date.now()));
}

// Periodic sweep: HTTP checks, state re-check, reminders, daily report
let sweeping = false;
async function sweep() {
  if (sweeping) return;
  sweeping = true;
  beat();
  try {
    for (const guild of client.guilds.cache.values()) {
      const cfg = db.guilds[guild.id];
      if (!cfg) continue;
      try {
        await Promise.all(
          Object.values(cfg.bots)
            .filter((rec) => rec.url)
            .map((rec) => checkUrl(rec.url).then((up) => { rec.httpUp = up; })),
        );
        // timed maintenance ended: resume alerts, and say so if the bot is still down
        for (const [id, rec] of Object.entries(cfg.bots)) {
          if (!rec.paused || !rec.pausedUntil || rec.pausedUntil > Date.now()) continue;
          rec.paused = false;
          rec.pausedUntil = null;
          save();
          updatePanel(guild);
          if (rec.status === 'offline') {
            const now = Date.now();
            rec.lastReminder = now;
            await sendNotice(guild, cfg, id, 'offline', now - (rec.since || now), now, { kind: 'reminder' });
          }
        }
        // scheduled maintenance window opened/closed: refresh the panel, and say so if the bot is still down at the end
        for (const [id, rec] of Object.entries(cfg.bots)) {
          const on = inMaint(rec);
          if (!!rec.maintOn === on) continue;
          rec.maintOn = on;
          save();
          updatePanel(guild);
          if (!on && rec.status === 'offline' && !rec.paused) {
            const now = Date.now();
            rec.lastReminder = now;
            await sendNotice(guild, cfg, id, 'offline', now - (rec.since || now), now, { kind: 'reminder' });
          }
        }
        for (const id of Object.keys(cfg.bots)) {
          const member = guild.members.cache.get(id);
          report(guild, id, effective(cfg.bots[id], member ? toState(member.presence) : 'offline'));
        }
        await checkFlapEnd(guild);
        await checkReminders(guild);
        await checkEscalations(guild);
        await checkDailyReport(guild);
        await checkWeeklyReport(guild);
      } catch (e) {
        console.error('sweep error:', e.message);
      }
    }
  } finally {
    sweeping = false;
  }
}

client.on(Events.PresenceUpdate, (oldP, newP) => {
  if (!newP || !newP.guild) return;
  const cfg = db.guilds[newP.guild.id];
  if (!cfg || !cfg.bots[newP.userId]) return;
  report(newP.guild, newP.userId, effective(cfg.bots[newP.userId], toState(newP)));
});

// ---------- Slash command definitions ----------
const botOpt = (desc) => (o) => o.setName('bot').setDescription(desc).setRequired(true);
const textTypes = [ChannelType.GuildText, ChannelType.GuildAnnouncement];

const commands = [
  new SlashCommandBuilder()
    .setName('monitor')
    .setDescription('Monitor the online/offline status of bots')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setDMPermission(false)
    .addSubcommand((s) => s.setName('add').setDescription('Start monitoring a bot').addUserOption(botOpt('Bot to monitor')))
    .addSubcommand((s) => s.setName('remove').setDescription('Stop monitoring a bot').addUserOption(botOpt('Bot to remove')))
    .addSubcommand((s) =>
      s.setName('channel').setDescription('Set the notification channel')
        .addChannelOption((o) => o.setName('channel').setDescription('Notification channel').addChannelTypes(...textTypes).setRequired(true)))
    .addSubcommand((s) =>
      s.setName('role').setDescription('Set a role to ping when a bot goes offline (leave empty to clear)')
        .addRoleOption((o) => o.setName('role').setDescription('Role to ping')))
    .addSubcommand((s) => s.setName('list').setDescription('Show the status of all monitored bots'))
    .addSubcommand((s) => s.setName('stats').setDescription('Detailed stats and uptime for one bot').addUserOption(botOpt('Bot to inspect')))
    .addSubcommand((s) => s.setName('history').setDescription('Recent downtime incidents for one bot').addUserOption(botOpt('Bot to inspect')))
    .addSubcommand((s) =>
      s.setName('panel').setDescription('Post a live status panel that updates automatically')
        .addChannelOption((o) => o.setName('channel').setDescription('Channel for the panel (default: here)').addChannelTypes(...textTypes)))
    .addSubcommand((s) =>
      s.setName('pause').setDescription('Maintenance mode: stop alerts for a bot')
        .addUserOption(botOpt('Bot to pause'))
        .addIntegerOption((o) => o.setName('minutes').setDescription('Auto-resume after this many minutes (1-10080)').setMinValue(1).setMaxValue(10080)))
    .addSubcommand((s) => s.setName('resume').setDescription('End maintenance mode for a bot').addUserOption(botOpt('Bot to resume')))
    .addSubcommand((s) =>
      s.setName('reminder').setDescription('Repeat the alert while a bot stays offline')
        .addIntegerOption((o) => o.setName('minutes').setDescription('Interval in minutes (5-1440, 0 = off)').setMinValue(0).setMaxValue(1440)))
    .addSubcommand((s) => s.setName('dm').setDescription('Toggle DM alerts for yourself'))
    .addSubcommand((s) =>
      s.setName('webhook').setDescription('Also send alerts to Discord webhooks (up to 7, any channel)')
        .addStringOption((o) => o.setName('action').setDescription('What to do').setRequired(true)
          .addChoices({ name: 'add', value: 'add' }, { name: 'remove', value: 'remove' }, { name: 'list', value: 'list' }))
        .addStringOption((o) => o.setName('value').setDescription('Webhook URL (add) or its number (remove)').setMaxLength(300)))
    .addSubcommand((s) =>
      s.setName('url').setDescription('Add an HTTP health check URL for a bot (leave URL empty to clear)')
        .addUserOption(botOpt('Bot to check'))
        .addStringOption((o) => o.setName('url').setDescription('http(s) URL to check').setMaxLength(300)))
    .addSubcommand((s) =>
      s.setName('report').setDescription('Daily uptime report at a given hour')
        .addIntegerOption((o) => o.setName('hour').setDescription('Hour 0-23 (report time zone), -1 = off').setMinValue(-1).setMaxValue(23)))
    .addSubcommand((s) =>
      s.setName('prefix').setDescription('Show or change the prefix for chat commands')
        .addStringOption((o) => o.setName('prefix').setDescription('New prefix (1-5 characters)').setMaxLength(5)))
    .addSubcommand((s) =>
      s.setName('schedule').setDescription('Daily maintenance window for a bot (no alerts during it)')
        .addUserOption(botOpt('Bot to schedule'))
        .addStringOption((o) => o.setName('start').setDescription('Start time HH:MM in the report time zone, or "off"').setMaxLength(5))
        .addIntegerOption((o) => o.setName('minutes').setDescription('Window length in minutes (1-1440)').setMinValue(1).setMaxValue(1440)))
    .addSubcommand((s) =>
      s.setName('group').setDescription('Bot groups: pause, resume or view several bots at once')
        .addStringOption((o) => o.setName('action').setDescription('What to do').setRequired(true)
          .addChoices(...['add', 'remove', 'list', 'pause', 'resume', 'delete'].map((v) => ({ name: v, value: v }))))
        .addStringOption((o) => o.setName('name').setDescription('Group name (letters, numbers, - _)').setMaxLength(20))
        .addUserOption((o) => o.setName('bot').setDescription('Bot (for add / remove)'))
        .addIntegerOption((o) => o.setName('minutes').setDescription('Pause length in minutes (1-10080)').setMinValue(1).setMaxValue(10080)))
    .addSubcommand((s) =>
      s.setName('export').setDescription('Download downtime history as a CSV file')
        .addUserOption((o) => o.setName('bot').setDescription('Bot to export (default: all)')))
    .addSubcommand((s) =>
      s.setName('settings').setDescription('Alert confirmation, escalation, weekly report and language')
        .addStringOption((o) => o.setName('setting').setDescription('Which setting').setRequired(true)
          .addChoices({ name: 'confirm (checks before an offline alert, 1-5)', value: 'confirm' },
            { name: 'escalate (minutes before the escalation alert, off)', value: 'escalate' },
            { name: 'weekly (day: mon-sun, off)', value: 'weekly' },
            { name: 'lang (en / id)', value: 'lang' }))
        .addStringOption((o) => o.setName('value').setDescription('New value (leave empty to see the current one)').setMaxLength(10))
        .addRoleOption((o) => o.setName('role').setDescription('Escalation only: role to ping')))
    .addSubcommand((s) => s.setName('check').setDescription('Diagnose why alerts are not arriving'))
    .addSubcommand((s) => s.setName('test').setDescription('Send a test notification to the alert channel'))
    .addSubcommand((s) => s.setName('ping').setDescription('Check bot latency'))
    .addSubcommand((s) => s.setName('help').setDescription('Show all commands')),
  // Public commands: open to everyone (needed for top.gg review and regular users)
  new SlashCommandBuilder().setName('help').setDescription('Show all commands and how to use the bot'),
  new SlashCommandBuilder().setName('invite').setDescription('Get the invite link'),
  new SlashCommandBuilder().setName('vote').setDescription('Vote for the bot on top.gg'),
  new SlashCommandBuilder().setName('about').setDescription('About the bot: stats and links'),
  new SlashCommandBuilder().setName('privacy').setDescription('What data the bot stores'),
].map((c) => c.toJSON());

// ---------- Prefix command aliases ----------
const ALIASES = {
  add: 'add', watch: 'add',
  remove: 'remove', delete: 'remove', rm: 'remove', unwatch: 'remove',
  channel: 'channel', ch: 'channel',
  role: 'role',
  list: 'list', ls: 'list', status: 'list',
  stats: 'stats', info: 'stats',
  history: 'history', log: 'history',
  panel: 'panel',
  pause: 'pause', resume: 'resume',
  reminder: 'reminder', remind: 'reminder',
  prefix: 'prefix',
  dm: 'dm',
  webhook: 'webhook', webhooks: 'webhook',
  url: 'url', health: 'url',
  report: 'report', daily: 'report',
  check: 'check', diag: 'check',
  confirm: 'confirm',
  escalate: 'escalate', escalation: 'escalate',
  schedule: 'schedule', maint: 'schedule',
  group: 'group', groups: 'group',
  weekly: 'weekly',
  export: 'export', csv: 'export',
  lang: 'lang', language: 'lang',
  test: 'test',
  ping: 'ping',
  help: 'help', h: 'help',
  invite: 'invite', vote: 'vote',
  about: 'about', botinfo: 'about',
  privacy: 'privacy',
};
const PUBLIC_SUBS = ['help', 'ping', 'invite', 'vote', 'about', 'privacy'];

// ---------- Public info commands (help / invite / vote / about / privacy) ----------
const voteUrl = () => `https://top.gg/bot/${client.user.id}/vote`;
const inviteUrl = () => client.generateInvite({
  scopes: ['bot', 'applications.commands'],
  permissions: [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.EmbedLinks,
    PermissionFlagsBits.ReadMessageHistory,
  ],
});
function linkLines() {
  const lines = [`[Invite me](${inviteUrl()})`, `[Vote on top.gg](${voteUrl()})`];
  if (SUPPORT_URL) lines.push(`[Support server](${SUPPORT_URL})`);
  return lines.join(' • ');
}
function publicEmbed(name, guildId) {
  if (name === 'help') return helpEmbed(guildId);
  const e = new EmbedBuilder().setColor(0x5865f2);
  if (name === 'invite') {
    return e.setTitle('Invite Bot Monitor').setDescription(`${linkLines()}\n\nAfter inviting, enable Presence Intent on the monitored bots' server and run \`/monitor add\`.`);
  }
  if (name === 'vote') {
    return e.setTitle('Support the bot').setDescription(`Enjoying Bot Monitor? Vote for it here:\n${voteUrl()}`);
  }
  if (name === 'privacy') {
    return e.setTitle('Privacy').setDescription([
      'Bot Monitor stores only what it needs to work, in a local `data.json`:',
      '• per server: alert channel/role IDs, prefix, report settings',
      '• per monitored bot: its ID, online/offline history, optional health URL',
      '• user IDs of people who turned on DM alerts (the `dm` command)',
      '• webhook URLs you add for alerts (kept private, never displayed)',
      '',
      'It does **not** store message content, and prefix commands are only read to detect the command prefix.',
      'Turn DM alerts off with `dm`. Remove a bot with `remove`. To delete all server data, kick the bot or ask the owner.',
    ].join('\n'));
  }
  // about
  const monitored = Object.values(db.guilds).reduce((n, c) => n + Object.keys(c.bots || {}).length, 0);
  return e
    .setTitle('Bot Monitor')
    .setDescription('Watches other Discord bots and alerts you when they go offline or come back online, with uptime stats, history, a live panel and daily reports.')
    .addFields(
      { name: 'Servers', value: String(client.guilds.cache.size), inline: true },
      { name: 'Bots monitored', value: String(monitored), inline: true },
      { name: 'Uptime', value: fmtDuration(process.uptime() * 1000), inline: true },
      { name: 'Latency', value: `${Math.round(client.ws.ping)}ms`, inline: true },
      { name: 'Help', value: `\`/help\` or \`${prefixOf(guildId)}help\``, inline: true },
      { name: 'Links', value: linkLines() },
    );
}
const PUBLIC_SLASH = ['help', 'invite', 'vote', 'about', 'privacy'];

// Optional: post server count to top.gg (set TOPGG_TOKEN)
async function postTopggStats() {
  if (!TOPGG_TOKEN || !client.user) return;
  try {
    const res = await fetch(`https://top.gg/api/bots/${client.user.id}/stats`, {
      method: 'POST',
      headers: { Authorization: TOPGG_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ server_count: client.guilds.cache.size }),
    });
    if (!res.ok) console.error('top.gg stats failed:', res.status);
  } catch (e) {
    console.error('top.gg stats error:', e.message);
  }
}

function helpEmbed(guildId) {
  const p = prefixOf(guildId);
  return new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle('Bot Monitor — Commands')
    .setDescription(`Use \`/monitor <command>\` or the prefix \`${p}<command>\`. Prefix commands need **Manage Server**.`)
    .addFields(
      { name: 'Setup', value: [
        `\`${p}add @bot\` — start monitoring (max ${MAX_BOTS})`,
        `\`${p}remove @bot\` — stop monitoring`,
        `\`${p}channel #channel\` — alert channel`,
        `\`${p}role @role\` — role to ping on offline (no arg = clear)`,
        `\`${p}reminder <minutes>\` — repeat alert while offline (0 = off)`,
        `\`${p}prefix <new>\` — change the chat prefix`,
        `\`${p}dm\` — toggle DM alerts for yourself`,
        `\`${p}webhook add <url>\` / \`remove <n>\` / \`list\` — extra alert channels (max ${MAX_WEBHOOKS})`,
        `\`${p}url @bot <url>\` — HTTP health check (no url = clear)`,
        `\`${p}report <hour|off>\` — daily uptime report`,
      ].join('\n') },
      { name: 'Info', value: [
        `\`${p}list\` — status of all bots`,
        `\`${p}stats @bot\` — uptime and last on/off`,
        `\`${p}history @bot\` — last downtime incidents`,
        `\`${p}panel [#channel]\` — live status panel`,
        `\`${p}ping\` — bot latency`,
      ].join('\n') },
      { name: 'Advanced', value: [
        `\`${p}confirm <1-5>\` — checks in a row before an offline alert (1 = off)`,
        `\`${p}escalate <minutes|off> [@role]\` — louder alert if still offline`,
        `\`${p}schedule @bot <HH:MM> <minutes>\` — daily maintenance window (\`off\` clears)`,
        `\`${p}group add|remove <name> @bot\` • \`pause|resume|delete <name>\` • \`list\``,
        `\`${p}weekly <mon-sun|off>\` — weekly report`,
        `\`${p}export [@bot]\` — downtime history as CSV`,
        `\`${p}lang <en|id>\` — alert/panel/report language`,
      ].join('\n') },
      { name: 'Maintenance', value: [
        `\`${p}pause @bot [minutes]\` — track but don't alert (optional auto-resume)`,
        `\`${p}resume @bot\` — alerts back on`,
        `\`${p}check\` — find out why alerts are not arriving`,
        `\`${p}test\` — send a sample alert`,
      ].join('\n') },
      { name: 'Bot', value: [
        `\`${p}invite\` • \`${p}vote\` • \`${p}about\` • \`${p}privacy\` (open to everyone)`,
        'Also available as slash commands: `/help`, `/invite`, `/vote`, `/about`, `/privacy`.',
      ].join('\n') },
      { name: 'Links', value: linkLines() },
    );
}

// ---------- Shared command logic ----------
// ctx: { guild, guildId, channel, sub, reply(payload), defer(), getBot(), getChannel(), getRole(), getNumber(), getText() }
async function run(ctx) {
  const cfg = g(ctx.guildId);
  const guild = ctx.guild;
  const sub = ctx.sub;
  const needBot = async () => {
    const user = await ctx.getBot();
    if (!user) await ctx.reply('❌ Tell me which bot: mention it or paste its ID.');
    return user;
  };

  try {
    if (['help', 'invite', 'vote', 'about', 'privacy'].includes(sub)) {
      return ctx.reply({ embeds: [publicEmbed(sub, ctx.guildId)] });
    }

    if (sub === 'ping') return ctx.reply(`🏓 Pong! WebSocket latency: **${Math.round(client.ws.ping)}ms**`);

    if (sub === 'channel') {
      const ch = await ctx.getChannel();
      if (!ch || !ch.isTextBased()) return ctx.reply('❌ Pick a text channel (mention it or paste its ID).');
      cfg.channelId = ch.id;
      save();
      return ctx.reply(`✅ Alerts will be sent to ${ch}.`);
    }

    if (sub === 'role') {
      const role = await ctx.getRole();
      cfg.roleId = role ? role.id : null;
      save();
      return ctx.reply(role ? `✅ ${role} will be pinged when a bot goes offline.` : '✅ Role ping cleared.');
    }

    if (sub === 'reminder') {
      const n = await ctx.getNumber();
      if (n === null || n === undefined || Number.isNaN(n)) {
        return ctx.reply(cfg.reminderMin
          ? `ℹ️ Reminders repeat every **${cfg.reminderMin} min** while a bot stays offline.`
          : 'ℹ️ Reminders are **off**. Set minutes (5-1440) to turn them on.');
      }
      if (n !== 0 && (n < 5 || n > 1440)) return ctx.reply('❌ Use 0 (off) or a value between 5 and 1440 minutes.');
      cfg.reminderMin = n;
      save();
      return ctx.reply(n ? `✅ Offline bots will be re-announced every **${n} min**.` : '✅ Reminders turned off.');
    }

    if (sub === 'webhook') {
      const { action, value } = await ctx.getWebhook();
      const p = prefixOf(ctx.guildId);
      if (action === 'add') {
        if (!WEBHOOK_RE.test(value || '')) return ctx.reply('❌ Paste a full Discord webhook URL (https://discord.com/api/webhooks/...).');
        if (cfg.webhooks.some((w) => w.url === value)) return ctx.reply('ℹ️ That webhook is already added.');
        if (cfg.webhooks.length >= MAX_WEBHOOKS) return ctx.reply(`❌ Limit reached (${MAX_WEBHOOKS} webhooks). Remove one first.`);
        await ctx.defer();
        const info = await fetch(value, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) })
          .then((r) => (r.ok ? r.json() : null)).catch(() => null);
        if (!info) return ctx.reply('❌ That webhook does not work. Check the URL or create a new one.');
        cfg.webhooks.push({ url: value, name: info.name || 'webhook', channelId: info.channel_id || null });
        save();
        return ctx.reply(`✅ Webhook **${info.name || 'webhook'}** added as #${cfg.webhooks.length} (${cfg.webhooks.length}/${MAX_WEBHOOKS}). Run \`${p}test\` to try it.`);
      }
      if (action === 'remove') {
        const n = parseInt(value, 10);
        if (!(n >= 1 && n <= cfg.webhooks.length)) return ctx.reply(`❌ Give the number from \`${p}webhook list\`.`);
        const [gone] = cfg.webhooks.splice(n - 1, 1);
        save();
        return ctx.reply(`🗑️ Webhook **${gone.name}** removed.`);
      }
      if (action !== 'list') return ctx.reply(`ℹ️ Use \`${p}webhook add <url>\`, \`${p}webhook remove <number>\` or \`${p}webhook list\`.`);
      if (!cfg.webhooks.length) return ctx.reply(`No webhooks yet. Alerts can also go to up to ${MAX_WEBHOOKS} webhooks: \`${p}webhook add <url>\`.`);
      return ctx.reply(cfg.webhooks.map((w, i) => `**${i + 1}.** ${w.name}${w.channelId ? ` → <#${w.channelId}>` : ''}`).join('\n'));
    }

    if (sub === 'confirm') {
      const v = await ctx.arg('value', 0);
      if (v === null) return ctx.reply(cfg.confirm > 1 ? `ℹ️ An offline alert needs **${cfg.confirm}** checks in a row.` : 'ℹ️ Alerts are sent as soon as a bot goes offline (confirmation **off**). Set 2-5 to wait for repeated checks.');
      const n = /^off$/i.test(v) ? 1 : parseInt(v, 10);
      if (!(n >= 1 && n <= 5)) return ctx.reply('❌ Use a number from 1 to 5 (1 = off).');
      cfg.confirm = n;
      save();
      return ctx.reply(n > 1
        ? `✅ A bot must stay offline for **${n}** checks in a row (about ${Math.round((DEBOUNCE_MS + (n - 1) * SWEEP_MS) / 1000)}s) before I alert. Back-online alerts are not delayed.`
        : '✅ Confirmation off: alerts are sent right away.');
    }

    if (sub === 'escalate') {
      const v = await ctx.arg('value', 0);
      if (v === null) {
        return ctx.reply(cfg.escalateMin
          ? `ℹ️ Escalation after **${cfg.escalateMin} min** offline${cfg.escalateRoleId ? `, pinging <@&${cfg.escalateRoleId}>` : ' (pings the alert role)'}.`
          : 'ℹ️ Escalation is **off**. Set minutes (5-10080), optionally with a role to ping.');
      }
      const n = /^off$/i.test(v) ? 0 : parseInt(v, 10);
      if (!(n === 0 || (n >= 5 && n <= 10080))) return ctx.reply('❌ Use off, or 5-10080 minutes.');
      const role = n ? await ctx.getRole(1) : null;
      cfg.escalateMin = n;
      if (!n) cfg.escalateRoleId = null;
      else if (role) cfg.escalateRoleId = role.id;
      save();
      return ctx.reply(n
        ? `✅ If a bot is still offline after **${n} min**, I post one escalation alert pinging ${cfg.escalateRoleId ? `<@&${cfg.escalateRoleId}>` : 'the alert role'}.`
        : '✅ Escalation turned off.');
    }

    if (sub === 'weekly') {
      const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
      const v = await ctx.arg('value', 0);
      const hour = cfg.reportHour === null || cfg.reportHour === undefined ? 9 : cfg.reportHour;
      if (v === null) {
        return ctx.reply(cfg.weeklyDay === null ? 'ℹ️ Weekly report is **off**. Use `weekly mon` (any day) to turn it on.'
          : `ℹ️ Weekly report: every **${days[cfg.weeklyDay]}** at ${String(hour).padStart(2, '0')}:00.`);
      }
      if (/^off$/i.test(v)) { cfg.weeklyDay = null; save(); return ctx.reply('✅ Weekly report turned off.'); }
      const d = days.indexOf(v.toLowerCase().slice(0, 3));
      if (d < 0) return ctx.reply('❌ Use a day (mon, tue, wed, thu, fri, sat, sun) or off.');
      cfg.weeklyDay = d;
      save();
      return ctx.reply(`✅ Weekly report every **${days[d]}** at ${String(hour).padStart(2, '0')}:00 (the daily report hour, 09:00 if that is off), in the alert channel.`);
    }

    if (sub === 'lang') {
      const v = ((await ctx.arg('value', 0)) || '').toLowerCase();
      if (!v) return ctx.reply(`ℹ️ Language: **${cfg.lang}**. Use \`lang en\` or \`lang id\` (alerts, panel and reports; command replies stay English).`);
      if (!['en', 'id'].includes(v)) return ctx.reply('❌ Use en or id.');
      cfg.lang = v;
      save();
      updatePanel(guild);
      return ctx.reply(v === 'id' ? '✅ Alert, panel dan laporan sekarang berbahasa Indonesia.' : '✅ Alerts, panel and reports are now in English.');
    }

    if (sub === 'schedule') {
      const user = await needBot();
      if (!user) return;
      const rec = cfg.bots[user.id];
      if (!rec) return ctx.reply('ℹ️ That bot is not monitored.');
      const start = await ctx.arg('start', 1);
      const tz = `UTC${REPORT_TZ_OFFSET >= 0 ? '+' : ''}${REPORT_TZ_OFFSET}`;
      const hhmm = (w) => `${String(w.h).padStart(2, '0')}:${String(w.m).padStart(2, '0')}`;
      if (start === null) {
        return ctx.reply(rec.maint ? `ℹ️ <@${user.id}> has a daily maintenance window at **${hhmm(rec.maint)}** for **${rec.maint.dur} min** (${tz}).`
          : `ℹ️ No maintenance window for <@${user.id}>. Example: \`${prefixOf(ctx.guildId)}schedule @bot 02:00 60\`.`);
      }
      if (/^off$/i.test(start)) {
        delete rec.maint;
        delete rec.maintOn;
        save();
        updatePanel(guild);
        return ctx.reply(`✅ Maintenance window removed for <@${user.id}>.`);
      }
      const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(start);
      const dur = await ctx.int('minutes', 2);
      if (!m || !(dur >= 1 && dur <= 1440)) return ctx.reply('❌ Use a start time like 02:00 and a length of 1-1440 minutes.');
      rec.maint = { h: Number(m[1]), m: Number(m[2]), dur };
      save();
      updatePanel(guild);
      return ctx.reply(`✅ <@${user.id}> is in maintenance every day at **${hhmm(rec.maint)}** for **${dur} min** (${tz}). No alerts during that time.`);
    }

    if (sub === 'group') {
      const action = ((await ctx.arg('action', 0)) || 'list').toLowerCase();
      const name = ((await ctx.arg('name', 1)) || '').toLowerCase();
      const p = prefixOf(ctx.guildId);
      if (action === 'list') {
        const names = Object.keys(cfg.groups);
        if (!names.length) return ctx.reply(`No groups yet. Try \`${p}group add <name> @bot\`.`);
        return ctx.reply(names.map((n) => `**${n}** — ${cfg.groups[n].map((id) => `${icon((cfg.bots[id] || {}).status)} <@${id}>`).join(' ')}`).join('\n'));
      }
      if (!/^[a-z0-9_-]{1,20}$/.test(name)) return ctx.reply(`❌ Give a group name (1-20 letters, numbers, - or _): \`${p}group ${action} <name>\`.`);
      if (action === 'add' || action === 'remove') {
        const id = await ctx.botIdAt(2);
        if (!id || !cfg.bots[id]) return ctx.reply('❌ Mention a bot that is monitored.');
        if (action === 'add') {
          if (!cfg.groups[name] && Object.keys(cfg.groups).length >= MAX_GROUPS) return ctx.reply(`❌ Limit reached (${MAX_GROUPS} groups).`);
          cfg.groups[name] = cfg.groups[name] || [];
          if (!cfg.groups[name].includes(id)) cfg.groups[name].push(id);
          save();
          return ctx.reply(`✅ <@${id}> added to group **${name}** (${cfg.groups[name].length} bots).`);
        }
        if (!cfg.groups[name] || !cfg.groups[name].includes(id)) return ctx.reply('ℹ️ That bot is not in that group.');
        cfg.groups[name] = cfg.groups[name].filter((x) => x !== id);
        if (!cfg.groups[name].length) delete cfg.groups[name];
        save();
        return ctx.reply(`🗑️ <@${id}> removed from group **${name}**.`);
      }
      if (!cfg.groups[name]) return ctx.reply(`ℹ️ No group called **${name}**. See \`${p}group list\`.`);
      if (action === 'delete') {
        delete cfg.groups[name];
        save();
        return ctx.reply(`🗑️ Group **${name}** deleted (the bots are still monitored).`);
      }
      if (action === 'pause' || action === 'resume') {
        const mins = action === 'pause' ? await ctx.int('minutes', 2) : null;
        if (mins !== null && mins !== undefined && !(mins >= 1 && mins <= 10080)) return ctx.reply('❌ Use 1-10080 minutes, or leave it out to pause until `resume`.');
        for (const id of cfg.groups[name]) {
          const rec = cfg.bots[id];
          if (!rec) continue;
          rec.paused = action === 'pause';
          rec.pausedUntil = mins ? Date.now() + mins * 60000 : null;
        }
        save();
        updatePanel(guild);
        return ctx.reply(action === 'pause'
          ? `⏸️ Group **${name}** paused${mins ? ` for ${mins} min` : ' until resume'} (${cfg.groups[name].length} bots).`
          : `▶️ Group **${name}** resumed (${cfg.groups[name].length} bots).`);
      }
      return ctx.reply(`ℹ️ Use \`${p}group add|remove <name> @bot\`, \`pause|resume|delete <name>\` or \`list\`.`);
    }

    if (sub === 'export') {
      const id = await ctx.botIdAt(0);
      if (id && !cfg.bots[id]) return ctx.reply('ℹ️ That bot is not monitored.');
      const ids = id ? [id] : Object.keys(cfg.bots);
      const now = Date.now();
      const rows = ['bot_id,start_utc,end_utc,duration_seconds'];
      for (const b of ids) {
        for (const x of incidents(cfg.bots[b]).reverse()) {
          rows.push([b, new Date(x.start).toISOString(), x.end ? new Date(x.end).toISOString() : '', Math.round(((x.end || now) - x.start) / 1000)].join(','));
        }
      }
      if (rows.length === 1) return ctx.reply('✅ No downtime recorded yet, nothing to export.');
      return ctx.reply({ content: `📄 ${rows.length - 1} incident(s). An empty end time means the bot is still down.`, files: [new AttachmentBuilder(Buffer.from(rows.join('\n')), { name: 'incidents.csv' })] });
    }

    if (sub === 'dm') {
      const uid = ctx.userId;
      const idx = cfg.dmUsers.indexOf(uid);
      if (idx >= 0) {
        cfg.dmUsers.splice(idx, 1);
        save();
        return ctx.reply('🔕 DM alerts turned off for you.');
      }
      if (cfg.dmUsers.length >= MAX_DM_USERS) return ctx.reply(`❌ Limit reached (${MAX_DM_USERS} people per server).`);
      const u = await client.users.fetch(uid).catch(() => null);
      const sent = u && (await u.send(`🔔 DM alerts are on for **${guild.name}**. Use the dm command again to turn them off.`).then(() => true).catch(() => false));
      if (!sent) return ctx.reply('❌ I could not DM you. Allow DMs from server members, then try again.');
      cfg.dmUsers.push(uid);
      save();
      return ctx.reply('🔔 DM alerts turned on. Check your DMs.');
    }

    if (sub === 'url') {
      const user = await needBot();
      if (!user) return;
      const rec = cfg.bots[user.id];
      if (!rec) return ctx.reply('ℹ️ That bot is not monitored.');
      const url = await ctx.getUrl();
      if (!url) {
        delete rec.url;
        delete rec.httpUp;
        save();
        return ctx.reply(`✅ Health check cleared for <@${user.id}>.`);
      }
      if (!/^https?:\/\/\S+$/i.test(url)) return ctx.reply('❌ Use a full URL starting with http:// or https://');
      await ctx.defer();
      const up = await checkUrl(url);
      rec.url = url;
      rec.httpUp = up;
      save();
      const member = guild.members.cache.get(user.id);
      report(guild, user.id, effective(rec, member ? toState(member.presence) : 'offline'));
      return ctx.reply(`✅ Health check set for <@${user.id}>. The URL is currently ${up ? '🟢 up' : '🔴 down'}.\nThe bot counts as online only when its presence is online **and** the URL responds.`);
    }

    if (sub === 'report') {
      const h = await ctx.getNumber();
      const tz = `UTC${REPORT_TZ_OFFSET >= 0 ? '+' : ''}${REPORT_TZ_OFFSET}`;
      if (h === null || h === undefined || Number.isNaN(h)) {
        return ctx.reply(cfg.reportHour === null
          ? 'ℹ️ Daily report is **off**. Set an hour (0-23) to turn it on.'
          : `ℹ️ Daily report is posted at **${String(cfg.reportHour).padStart(2, '0')}:00** (${tz}).`);
      }
      if (h < -1 || h > 23) return ctx.reply('❌ Use an hour from 0 to 23, or off.');
      cfg.reportHour = h < 0 ? null : h;
      save();
      return ctx.reply(h < 0
        ? '✅ Daily report turned off.'
        : `✅ Daily uptime report will be posted at **${String(h).padStart(2, '0')}:00** (${tz}) in the alert channel.`);
    }

    if (sub === 'prefix') {
      const val = await ctx.getText();
      if (!val) return ctx.reply(`ℹ️ Current prefix: \`${prefixOf(ctx.guildId)}\``);
      if (/\s/.test(val) || val.length > 5) return ctx.reply('❌ Prefix must be 1-5 characters with no spaces.');
      cfg.prefix = val;
      save();
      return ctx.reply(`✅ Prefix changed to \`${val}\`. Try \`${val}help\`.`);
    }

    if (sub === 'add') {
      const user = await needBot();
      if (!user) return;
      if (!user.bot) return ctx.reply('❌ That user is not a bot.');
      if (user.id === client.user.id) return ctx.reply('❌ I cannot monitor myself.');
      if (cfg.bots[user.id]) return ctx.reply('ℹ️ That bot is already monitored.');
      if (Object.keys(cfg.bots).length >= MAX_BOTS) return ctx.reply(`❌ Limit reached (${MAX_BOTS} bots per server).`);
      // a bot outside this server never shows presence, so it would look offline forever and never alert
      if (!(await guild.members.fetch(user.id).catch(() => null))) return ctx.reply('❌ That bot is not in this server, so I cannot see its status. Invite it here first, then add it.');
      cfg.bots[user.id] = { status: 'unknown', since: Date.now() };
      save();
      await ctx.defer();
      await syncGuild(guild);
      const member = guild.members.cache.get(user.id);
      const state = member ? toState(member.presence) : 'offline';
      const rec = cfg.bots[user.id];
      if (rec.status === 'unknown') {
        const now = Date.now();
        pushLog(rec, state, now);
        rec.status = state;
        rec.since = now;
        save();
      }
      updatePanel(guild);
      const warn = cfg.channelId || cfg.webhooks.length ? '' : `\n⚠️ No alert channel set yet — use \`${prefixOf(ctx.guildId)}channel\`.`;
      return ctx.reply(`✅ Now monitoring <@${user.id}>. Current status: ${icon(state)} ${state}.${warn}`);
    }

    if (sub === 'remove') {
      const user = await needBot();
      if (!user) return;
      if (!cfg.bots[user.id]) return ctx.reply('ℹ️ That bot is not in the list.');
      delete cfg.bots[user.id];
      for (const n of Object.keys(cfg.groups)) {
        cfg.groups[n] = cfg.groups[n].filter((x) => x !== user.id);
        if (!cfg.groups[n].length) delete cfg.groups[n];
      }
      const key = `${ctx.guildId}:${user.id}`;
      const p = pending.get(key);
      if (p) { clearTimeout(p.timer); pending.delete(key); }
      save();
      updatePanel(guild);
      return ctx.reply(`🗑️ <@${user.id}> removed from monitoring.`);
    }

    if (sub === 'list') {
      const ids = Object.keys(cfg.bots);
      if (!ids.length) return ctx.reply(`No bots are monitored yet. Use \`${prefixOf(ctx.guildId)}add @bot\`.`);
      const now = Date.now();
      const lines = ids.map((id) => {
        const r = cfg.bots[id];
        const flag = (isPaused(r) ? ' ⏸️ paused' : '') + (r.url ? (r.httpUp === false ? ' 🌐❌' : ' 🌐✅') : '');
        return `${icon(r.status)} <@${id}> — ${r.status} for ${fmtDuration(now - (r.since || now))}${flag}`;
      });
      const embed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle('Monitored bots')
        .setDescription(lines.join('\n'))
        .setFooter({ text: cfg.channelId ? 'Alerts enabled' : 'Alert channel not set' });
      return ctx.reply({ embeds: [embed] });
    }

    if (sub === 'stats') {
      const user = await needBot();
      if (!user) return;
      const rec = cfg.bots[user.id];
      if (!rec) return ctx.reply('ℹ️ That bot is not monitored.');
      const now = Date.now();
      const week = incidents(rec).filter((x) => x.start >= now - 7 * 86400000);
      const embed = new EmbedBuilder()
        .setColor(rec.status === 'online' ? 0x2ecc71 : 0xe74c3c)
        .setTitle(`${icon(rec.status)} ${user.username}`)
        .setThumbnail(user.displayAvatarURL())
        .addFields(
          { name: 'Status', value: `${rec.status}${isPaused(rec) ? ' (paused)' : ''}${rec.flapping ? ' (unstable)' : ''} for ${fmtDuration(now - (rec.since || now))}`, inline: false },
          { name: 'Uptime 24h', value: fmtUptime(rec, 86400000), inline: true },
          { name: 'Uptime 7d', value: fmtUptime(rec, 7 * 86400000), inline: true },
          { name: 'Uptime 30d', value: fmtUptime(rec, 30 * 86400000), inline: true },
          { name: 'Incidents (7d)', value: String(week.length), inline: true },
          { name: 'Last offline', value: rec.lastOffline ? ts(rec.lastOffline) : 'never seen', inline: false },
          { name: 'Last online', value: rec.lastOnline ? ts(rec.lastOnline) : 'never seen', inline: false },
        )
        .setFooter({ text: 'Uptime counts only time since monitoring started (gaps while I was down are excluded)' });
      return ctx.reply({ embeds: [embed] });
    }

    if (sub === 'history') {
      const user = await needBot();
      if (!user) return;
      const rec = cfg.bots[user.id];
      if (!rec) return ctx.reply('ℹ️ That bot is not monitored.');
      const list = incidents(rec).slice(0, 10);
      if (!list.length) return ctx.reply(`✅ No downtime recorded for <@${user.id}>.`);
      const lines = list.map((x) =>
        x.end
          ? `🔴 ${ts(x.start)}\n└ down for **${fmtDuration(x.end - x.start)}**`
          : `🔴 ${ts(x.start)}\n└ **still down** (${fmtDuration(Date.now() - x.start)})`);
      const embed = new EmbedBuilder()
        .setColor(0xe67e22)
        .setTitle(`Downtime history — ${user.username}`)
        .setDescription(lines.join('\n\n'))
        .setFooter({ text: `Showing the last ${list.length} incident(s)` });
      return ctx.reply({ embeds: [embed] });
    }

    if (sub === 'panel') {
      const ch = (await ctx.getChannel()) || ctx.channel;
      if (!ch || !ch.isTextBased()) return ctx.reply('❌ Pick a text channel.');
      await ctx.defer();
      if (cfg.panel) {
        const oldCh = await guild.channels.fetch(cfg.panel.channelId).catch(() => null);
        const oldMsg = oldCh && (await oldCh.messages.fetch(cfg.panel.messageId).catch(() => null));
        if (oldMsg) await oldMsg.delete().catch(() => {});
      }
      const msg = await ch.send({ embeds: [buildPanelEmbed(guild)] });
      cfg.panel = { channelId: ch.id, messageId: msg.id };
      save();
      return ctx.reply(`✅ Live panel posted in ${ch}. It refreshes automatically.`);
    }

    if (sub === 'pause' || sub === 'resume') {
      const user = await needBot();
      if (!user) return;
      const rec = cfg.bots[user.id];
      if (!rec) return ctx.reply('ℹ️ That bot is not monitored.');
      const mins = sub === 'pause' ? await ctx.getNumber(1) : null;
      if (mins !== null && !(mins >= 1 && mins <= 10080)) return ctx.reply('❌ Use 1-10080 minutes, or leave it out to pause until `resume`.');
      rec.paused = sub === 'pause';
      rec.pausedUntil = mins ? Date.now() + mins * 60000 : null;
      save();
      updatePanel(guild);
      return ctx.reply(rec.paused
        ? `⏸️ Maintenance mode on for <@${user.id}>. ${mins ? `Auto-resumes in ${mins} min. ` : ''}Status is still tracked, but no alerts are sent.`
        : `▶️ Alerts resumed for <@${user.id}>.`);
    }

    if (sub === 'test') {
      if (!cfg.channelId && !cfg.webhooks.length) return ctx.reply(`❌ Set an alert channel (\`${prefixOf(ctx.guildId)}channel\`) or add a webhook first.`);
      const start = Date.now();
      const ok = await sendNotice(guild, cfg, client.user.id, 'offline', 3600000, start, { ping: false, dm: false, buttons: false });
      const err = cfg.lastAlertError && cfg.lastAlertError.at >= start ? cfg.lastAlertError.msg : null;
      if (err) return ctx.reply(`❌ The alert channel failed: ${err}\nI need View Channel, Send Messages and Embed Links there. Run \`${prefixOf(ctx.guildId)}check\` for details.`);
      return ctx.reply(ok ? '✅ Test alert sent (it uses this bot as the sample, no role ping).' : '❌ I cannot access the alert channel.');
    }

    if (sub === 'check') {
      await ctx.defer();
      const ids = Object.keys(cfg.bots);
      if (ids.length) await guild.members.fetch({ user: ids, withPresences: true }).catch(() => {});
      const lines = [];
      if (!cfg.channelId) {
        lines.push(cfg.webhooks.length ? '📢 Alert channel: not set (webhooks only)' : '📢 Alert channel: ❌ **not set**, so nothing can be posted');
      } else {
        const ch = await guild.channels.fetch(cfg.channelId).catch(() => null);
        const perms = ch && ch.permissionsFor(guild.members.me);
        const missing = ch ? ['ViewChannel', 'SendMessages', 'EmbedLinks'].filter((p) => !perms.has(PermissionFlagsBits[p])) : [];
        lines.push(!ch ? '📢 Alert channel: ❌ not found, or I cannot see it'
          : `📢 Alert channel ${ch}: ${missing.length ? `❌ missing ${missing.join(', ')}` : '✅ I can post there'}`);
      }
      lines.push(`🪝 Webhooks: ${cfg.webhooks.length}`);
      if (cfg.lastAlertError) lines.push(`⚠️ Last failed alert <t:${Math.floor(cfg.lastAlertError.at / 1000)}:R>: ${cfg.lastAlertError.msg}`);
      lines.push('', ids.length ? '**Monitored bots**' : 'No bots are monitored yet.');
      for (const id of ids) {
        const r = cfg.bots[id];
        const m = guild.members.cache.get(id);
        const seen = !m ? '❌ not in this server' : m.presence ? `presence **${m.presence.status}**` : 'no presence data (counts as offline)';
        lines.push(`${icon(r.status)} <@${id}> recorded **${r.status}** • ${seen}${isPaused(r) ? ' • ⏸️ **PAUSED / maintenance window, no alerts**' : ''}${r.flapping ? ' • ⚠️ flapping (single alerts muted)' : ''}${r.url ? ` • health URL ${r.httpUp === false ? 'down' : 'up'}` : ''}`);
      }
      return ctx.reply({
        embeds: [new EmbedBuilder().setColor(0x5865f2).setTitle('Alert check').setDescription(lines.join('\n'))
          .setFooter({ text: `Bot process up for ${fmtDuration(process.uptime() * 1000)}` })],
      });
    }
  } catch (e) {
    console.error('Command error:', e);
    return ctx.reply('❌ Something went wrong. Please try again.').catch(() => {});
  }
}

// ---------- Slash adapter ----------
const toPayload = (p) => (typeof p === 'string' ? { content: p } : p);

client.on(Events.InteractionCreate, async (i) => {
  if (!i.isChatInputCommand()) return;
  if (PUBLIC_SLASH.includes(i.commandName)) {
    return i.reply({ embeds: [publicEmbed(i.commandName, i.guildId)] }).catch(() => {});
  }
  if (i.commandName !== 'monitor') return;
  const ctx = {
    guild: i.guild,
    guildId: i.guildId,
    channel: i.channel,
    sub: i.options.getSubcommand() === 'settings' ? i.options.getString('setting') : i.options.getSubcommand(),
    userId: i.user.id,
    reply: (p) => (i.deferred || i.replied
      ? i.editReply(toPayload(p))
      : i.reply({ ...toPayload(p), ephemeral: true })),
    defer: async () => { if (!i.deferred && !i.replied) await i.deferReply({ ephemeral: true }); },
    getBot: async () => i.options.getUser('bot'),
    getChannel: async () => i.options.getChannel('channel'),
    getRole: async () => i.options.getRole('role'),
    getNumber: async () => {
      const v = i.options.getInteger('minutes');
      return v !== null ? v : i.options.getInteger('hour');
    },
    getUrl: async () => i.options.getString('url'),
    getText: async () => i.options.getString('prefix'),
    arg: async (name) => i.options.getString(name),
    int: async (name) => i.options.getInteger(name),
    botIdAt: async () => { const u = i.options.getUser('bot'); return u ? u.id : null; },
    getWebhook: async () => ({ action: i.options.getString('action'), value: i.options.getString('value') }),
  };
  await run(ctx);
});

// ---------- Buttons on offline alerts: Pause 1h / Check now ----------
client.on(Events.InteractionCreate, async (i) => {
  if (!i.isButton() || !i.guild) return;
  const [act, botId] = i.customId.split(':');
  if (act !== 'pause' && act !== 'check') return;
  const reply = (content) => i.reply({ content, ephemeral: true }).catch(() => {});
  if (!i.memberPermissions || !i.memberPermissions.has(PermissionFlagsBits.ManageGuild)) return reply('❌ You need the **Manage Server** permission.');
  const rec = g(i.guildId).bots[botId];
  if (!rec) return reply('ℹ️ That bot is no longer monitored.');
  if (act === 'pause') {
    rec.paused = true;
    rec.pausedUntil = Date.now() + 3600000;
    save();
    updatePanel(i.guild);
    return reply(`⏸️ <@${botId}> paused for 1 hour. Alerts resume automatically (use the resume command to end it sooner).`);
  }
  await i.deferReply({ ephemeral: true }).catch(() => {});
  await i.guild.members.fetch({ user: botId, withPresences: true }).catch(() => {});
  const m = i.guild.members.cache.get(botId);
  const state = effective(rec, m ? toState(m.presence) : 'offline');
  report(i.guild, botId, state);
  return i.editReply(`🔄 <@${botId}> is **${state}** right now${m ? '' : ' (not in this server)'}. Recorded status: **${rec.status}**.`).catch(() => {});
});

// ---------- Owner-only commands (prefix, hidden from help) ----------
// OWNER_ID (comma separated) overrides the application owner found at startup.
let ownerIds = (process.env.OWNER_ID || '').split(',').map((s) => s.trim()).filter(Boolean);
const notifyOwners = (text) => ownerIds.forEach((id) => client.users.fetch(id).then((u) => u.send(text)).catch(() => {}));

// Answers go by DM: the list holds other servers' names, so it must not show in a public channel.
async function ownerCommand(msg, name, args) {
  // oldest first keeps the numbers stable when new servers join
  const guilds = [...client.guilds.cache.values()].sort((a, b) => a.joinedTimestamp - b.joinedTimestamp);
  const dm = (p) => msg.author.send(p).then(() => msg.react('📬').catch(() => {}))
    .catch(() => msg.reply('❌ I could not DM you. Allow DMs from server members.').catch(() => {}));

  if (name === 'servers') {
    const PER = 20;
    const pages = Math.max(1, Math.ceil(guilds.length / PER));
    const page = Math.min(Math.max(parseInt(args[0], 10) || 1, 1), pages);
    const lines = guilds.slice((page - 1) * PER, page * PER).map((gd, i) =>
      `**${(page - 1) * PER + i + 1}.** ${gd.name} — \`${gd.id}\`\n└ ${gd.memberCount} members • ${Object.keys((db.guilds[gd.id] || {}).bots || {}).length} bots monitored • joined <t:${Math.floor(gd.joinedTimestamp / 1000)}:R>`);
    return dm({
      embeds: [new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle(`Servers (${guilds.length})`)
        .setDescription(lines.join('\n') || 'None.')
        .setFooter({ text: `Page ${page}/${pages} • ${prefixOf(msg.guild.id)}serverinvite <number or id>` })],
    });
  }

  // serverinvite: needs the Create Invite permission in that server
  const q = args[0] || '';
  const target = /^\d{1,4}$/.test(q) ? guilds[Number(q) - 1] : client.guilds.cache.get(q);
  if (!target) return dm('❌ Unknown server. Use a number or ID from the server list.');
  const ch = target.channels.cache.find((c) => c.type === ChannelType.GuildText
    && c.permissionsFor(target.members.me)?.has(PermissionFlagsBits.CreateInstantInvite));
  if (!ch) return dm(`❌ I cannot create invites in **${target.name}** (no channel where I have Create Invite).`);
  const inv = await ch.createInvite({ maxAge: 3600, maxUses: 1, unique: true, reason: 'Requested by the bot owner' }).catch(() => null);
  return dm(inv
    ? `🔗 **${target.name}** (\`${target.id}\`)\n${inv.url}\nExpires in 1 hour, single use.`
    : `❌ Could not create an invite in **${target.name}**.`);
}

// ---------- Prefix adapter ----------
const idFrom = (s) => {
  const m = s && s.match(/\d{17,20}/);
  return m ? m[0] : null;
};

client.on(Events.MessageCreate, async (msg) => {
  if (msg.author.bot || !msg.guild) return;
  const prefix = prefixOf(msg.guild.id);
  const text = msg.content.trim();

  // Mentioning the bot alone shows the prefix
  if (text === `<@${client.user.id}>` || text === `<@!${client.user.id}>`) {
    return msg.reply({ content: `My prefix here is \`${prefix}\` — try \`${prefix}help\`.`, allowedMentions: { repliedUser: false } }).catch(() => {});
  }
  if (!text.startsWith(prefix)) return;

  const args = text.slice(prefix.length).trim().split(/\s+/).filter(Boolean);
  let name = (args.shift() || '').toLowerCase();
  if (name === 'monitor') name = (args.shift() || 'help').toLowerCase();
  if (name === 'servers' || name === 'serverinvite') {
    if (!ownerIds.includes(msg.author.id)) return; // silent: the command stays hidden
    return ownerCommand(msg, name, args);
  }
  const sub = ALIASES[name];
  if (!sub) return;

  const open = PUBLIC_SUBS.includes(sub);
  if (!open && !(msg.member && msg.member.permissions.has(PermissionFlagsBits.ManageGuild))) {
    return msg.reply({ content: '❌ You need the **Manage Server** permission.', allowedMentions: { repliedUser: false } }).catch(() => {});
  }

  // The message holds a webhook URL (a secret), so remove it from the channel.
  if (sub === 'webhook' && (args[0] || '').toLowerCase() === 'add') {
    msg.delete().catch(() => msg.channel.send('⚠️ I could not delete your message. Delete it yourself: a webhook URL is a secret.').catch(() => {}));
  }

  const ctx = {
    guild: msg.guild,
    guildId: msg.guild.id,
    channel: msg.channel,
    sub,
    userId: msg.author.id,
    reply: (p) => (sub === 'webhook'
      ? msg.channel.send({ ...toPayload(p), allowedMentions: { parse: [] } }) // original may be deleted
      : msg.reply({ ...toPayload(p), allowedMentions: { parse: [], repliedUser: false } })),
    defer: async () => { await msg.channel.sendTyping().catch(() => {}); },
    getBot: async () => {
      const id = idFrom(args[0]);
      return id ? client.users.fetch(id).catch(() => null) : null;
    },
    getChannel: async () => {
      const id = idFrom(args[0]);
      return id ? msg.guild.channels.cache.get(id) || null : null;
    },
    getRole: async (at = 0) => {
      const id = idFrom(args[at]);
      return id ? msg.guild.roles.cache.get(id) || null : null;
    },
    getNumber: async (at = 0) => (args[at] === undefined ? null : /^off$/i.test(args[at]) ? -1 : parseInt(args[at], 10)),
    getUrl: async () => args[1] || null,
    getText: async () => args[0] || null,
    arg: async (name, at) => (args[at] === undefined ? null : args[at]),
    int: async (name, at) => (args[at] === undefined ? null : parseInt(args[at], 10)),
    botIdAt: async (at) => idFrom(args[at]),
    getWebhook: async () => ({ action: (args[0] || 'list').toLowerCase(), value: args[1] || null }),
  };
  await run(ctx);
});

// ---------- Ready ----------
client.once(Events.ClientReady, async () => {
  console.log(`Logged in as ${client.user.tag}`);
  if (!ownerIds.length) {
    const owner = (await client.application.fetch().catch(() => null))?.owner;
    const id = owner && (owner.ownerId || owner.id); // a Team has ownerId
    if (id) ownerIds = [id];
  }
  // Remove old GLOBAL slash commands left over from the previous bot setup.
  // (Per-server commands are overwritten below by guild.commands.set.)
  try {
    await client.application.commands.set([]);
    console.log('Old global commands cleared');
  } catch (e) {
    console.error('Could not clear global commands:', e.message);
  }
  const lastBeat = db.meta.lastBeat;
  if (lastBeat && Date.now() - lastBeat > GAP_MS) markGap(lastBeat, Date.now());
  beat();
  for (const guild of client.guilds.cache.values()) {
    try { await guild.commands.set(commands); } catch (e) { console.error(`Could not register commands in ${guild.name}:`, e.message); }
    await syncGuild(guild);
    updatePanel(guild);
  }
  setInterval(() => { sweep().catch((e) => console.error('sweep error:', e.message)); }, SWEEP_MS);
  postTopggStats();
  setInterval(postTopggStats, 30 * 60 * 1000);
  setInterval(() => {
    for (const guild of client.guilds.cache.values()) updatePanel(guild);
  }, PANEL_MS);
});

client.on(Events.GuildCreate, async (guild) => {
  notifyOwners(`➕ Added to **${guild.name}** (\`${guild.id}\`) • ${guild.memberCount} members • now in ${client.guilds.cache.size} servers`);
  try { await guild.commands.set(commands); } catch (_) { /* ignore */ }
});

// Kicked or removed: wipe that server's data (what /privacy promises), including saved webhook URLs.
client.on(Events.GuildDelete, (guild) => {
  notifyOwners(`➖ Removed from **${guild.name || guild.id}** (\`${guild.id}\`) • now in ${client.guilds.cache.size} servers`);
  delete db.guilds[guild.id];
  save();
});

// Hosts stop the bot with a signal; flush pending data first.
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { db.meta.lastBeat = Date.now(); saveNow(); process.exit(0); });

process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e));
client.login(TOKEN);
