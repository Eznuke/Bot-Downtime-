// Bot Monitor: maintenance mode. Answers every command with a notice and does no monitoring.
// data.json is only read (for server prefixes and live panels) and never written, so all settings survive.
// Switch on: set the startup file (JS_FILE) to maintenance.js and restart. Switch off: set it back to index.js.
try { require('dotenv').config(); } catch (_) { /* dotenv is optional */ }

const fs = require('fs');
const path = require('path');
const { Client, GatewayIntentBits, EmbedBuilder, ActivityType, Events } = require('discord.js');

const TOKEN = process.env.DISCORD_TOKEN;
const DEFAULT_PREFIX = process.env.DEFAULT_PREFIX || '?';
const SUPPORT_URL = process.env.SUPPORT_URL || 'https://discord.gg/VhWpAvDsGE';
const MESSAGE = process.env.MAINTENANCE_MESSAGE
  || 'Bot Monitor is closed for maintenance while it gets reworked. Monitoring is paused, so no offline or online alerts are sent for now. Your settings are kept and will be there when it is back.';

if (!TOKEN) {
  console.error('DISCORD_TOKEN is not set (environment variable).');
  process.exit(1);
}

let db = { guilds: {} };
try { db = JSON.parse(fs.readFileSync(path.join(__dirname, 'data.json'), 'utf8')); } catch (_) { /* no data yet */ }
const guilds = db.guilds || {};

// every prefix command word the real bot knows, so random "?something" chat is ignored
const COMMANDS = new Set(('monitor add watch remove delete rm unwatch channel ch role list ls status stats info history log '
  + 'panel pause resume reminder remind prefix dm webhook webhooks url health report daily check diag test ping help h '
  + 'invite vote about botinfo privacy').split(' '));

const notice = () => new EmbedBuilder()
  .setColor(0xe67e22)
  .setTitle('🛠️ Under maintenance')
  .setDescription(`${MESSAGE}\n\n[Support server](${SUPPORT_URL})`);

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
});

client.once(Events.ClientReady, async () => {
  console.log(`Maintenance mode: logged in as ${client.user.tag}`);
  client.user.setPresence({ status: 'dnd', activities: [{ name: 'Under maintenance', type: ActivityType.Playing }] });
  // a live panel would keep showing old statuses as if they were current
  for (const cfg of Object.values(guilds)) {
    if (!cfg.panel) continue;
    try {
      const ch = await client.channels.fetch(cfg.panel.channelId);
      const msg = await ch.messages.fetch(cfg.panel.messageId);
      await msg.edit({ embeds: [notice()] });
    } catch (_) { /* panel deleted or no access */ }
  }
});

client.on(Events.InteractionCreate, (i) => {
  if (i.isChatInputCommand()) i.reply({ embeds: [notice()], ephemeral: true }).catch(() => {});
});

const lastReply = new Map(); // channel id -> time, so a burst of commands gets one notice
client.on(Events.MessageCreate, (msg) => {
  if (msg.author.bot || !msg.guild) return;
  const text = msg.content.trim();
  const pinged = text === `<@${client.user.id}>` || text === `<@!${client.user.id}>`;
  if (!pinged) {
    const prefix = (guilds[msg.guild.id] || {}).prefix || DEFAULT_PREFIX;
    if (!text.startsWith(prefix)) return;
    if (!COMMANDS.has(text.slice(prefix.length).trim().split(/\s+/)[0].toLowerCase())) return;
  }
  if (Date.now() - (lastReply.get(msg.channelId) || 0) < 15000) return;
  lastReply.set(msg.channelId, Date.now());
  msg.reply({ embeds: [notice()], allowedMentions: { repliedUser: false } }).catch(() => {});
});

process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e));
client.login(TOKEN);
