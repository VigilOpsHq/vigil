import TelegramBot from 'node-telegram-bot-api';
import { PendingApproval, SystemSnapshot } from '../types';
import { execute, isSafeCommand } from '../executor';
import { log, error, info } from '../logger';
import { setupBackupCommands } from '../backup/telegram';
import { setupUpdateCommands } from '../update/telegram';
import { SERVER_NAME } from '../server-name';

const TOKEN = process.env.TELEGRAM_BOT_TOKEN ?? '';
const CHAT_ID = process.env.TELEGRAM_CHAT_ID ?? '';
const APPROVAL_TIMEOUT_MS =
  parseInt(process.env.APPROVAL_TIMEOUT_MINUTES ?? '10', 10) * 60 * 1000;

export const telegramEnabled = Boolean(TOKEN && CHAT_ID);

export const bot = new TelegramBot(TOKEN || 'disabled', { polling: telegramEnabled });

const pendingApprovals = new Map<string, PendingApproval>();

/**
 * Telegram allows one poller per bot token. When a second copy of Vigil (another server, or a
 * dev machine) uses the same token, every poll gets "409 Conflict" and the library logs it
 * every few seconds forever — while commands and approvals go to whichever copy wins.
 * Say it once an hour, plainly, and back off instead of fighting the other copy.
 */
const CONFLICT_BACKOFF_MS = 5 * 60 * 1000;
let lastConflictLog = 0;
let pollingPaused = false;

bot.on('polling_error', (err: Error & { code?: string; response?: { statusCode?: number } }) => {
  const conflict = err.response?.statusCode === 409 || /\b409\b/.test(err.message ?? '');
  if (!conflict) {
    error(`[telegram] Polling error: ${err.code ?? ''} ${err.message}`);
    return;
  }

  if (Date.now() - lastConflictLog > 60 * 60 * 1000) {
    lastConflictLog = Date.now();
    error('[telegram] Another program is using this bot token (409 Conflict). Telegram lets only one '
      + 'copy poll a bot, so commands and approval buttons may not reach this server. Stop the other '
      + 'copy, or give this server its own bot (new TELEGRAM_BOT_TOKEN from @BotFather).');
  }

  if (pollingPaused) return;
  pollingPaused = true;
  void bot.stopPolling().catch(() => undefined).finally(() => {
    setTimeout(() => {
      pollingPaused = false;
      void bot.startPolling().catch(() => undefined);
    }, CONFLICT_BACKOFF_MS);
  });
});

const escapeName = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Which server a message is from — several servers can share one chat. */
export function withServer(html: string): string {
  return `🖥 <b>${escapeName(SERVER_NAME)}</b>\n${html}`;
}

function mdToHtml(text: string): string {
  const escaped = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return escaped
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*([^*]+)\*/g, '<b>$1</b>');
}

export async function notify(message: string): Promise<void> {
  if (!telegramEnabled) return;
  try {
    await bot.sendMessage(CHAT_ID, withServer(mdToHtml(message)), { parse_mode: 'HTML', disable_web_page_preview: true });
  } catch (err) {
    error('Failed to send Telegram notification', err);
  }
}

/** An investigation result (already HTML), with a button that hands it to a coding agent. */
export async function notifyIncident(htmlText: string, incidentId: string): Promise<void> {
  if (!telegramEnabled) return;
  try {
    await bot.sendMessage(CHAT_ID, withServer(htmlText), {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: { inline_keyboard: [[{ text: '🧑‍💻 Fix prompt', callback_data: `fixprompt:${incidentId}` }]] },
    });
  } catch (err) {
    error('Failed to send incident to Telegram', err);
  }
}

/** A security alert (already HTML): Quarantine, when it is still running, and a fix prompt. */
export async function notifySecurity(htmlText: string, incidentId: string, container: string, offerQuarantine: boolean): Promise<void> {
  if (!telegramEnabled) return;
  const buttons = [
    ...(offerQuarantine ? [{ text: `🛑 Quarantine ${container}`.slice(0, 60), callback_data: `quarantine:${incidentId}` }] : []),
    { text: '🧑‍💻 Fix prompt', callback_data: `secprompt:${incidentId}` },
  ];
  try {
    await bot.sendMessage(CHAT_ID, withServer(htmlText), {
      parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: { inline_keyboard: [buttons] },
    });
  } catch (err) {
    error('Failed to send security alert to Telegram', err);
  }
}

async function sendSecurityPrompt(incidentId: string): Promise<void> {
  const { loadSecurityIncident, securityPrompt } = await import('../security');
  const i = loadSecurityIncident(incidentId);
  if (!i) {
    await notify(`Security incident \`${incidentId}\` is no longer stored on this server.`);
    return;
  }
  try {
    await bot.sendDocument(CHAT_ID, Buffer.from(securityPrompt(i), 'utf8'), {},
      { filename: `vigil-security-${i.container}-${i.id}.md`, contentType: 'text/markdown' });
    await notify(`Paste into Cursor, Claude Code or Copilot chat, in the repository of \`${i.container}\`.`);
  } catch (err) {
    error('Failed to send security prompt', err);
  }
}

/** `/security` — scan now and say what was found, without alerting through the watch. */
async function handleSecurity(): Promise<void> {
  const { scan, formatAlert } = await import('../security');
  await notify('🔐 Checking every container for signs of a break-in…');
  try {
    const r = await scan();
    if (r.hits.length === 0) {
      await notify(`✅ No signs of a break-in in ${r.scanned} containers.${r.hostProcesses ? '' : '\n\nLimited: Vigil cannot see host processes, so programs running from memory go unseen. Add `pid: host` to Vigil\'s docker-compose.yml.'}`);
      return;
    }
    for (const h of r.hits) {
      await bot.sendMessage(CHAT_ID, withServer(formatAlert(h.incident).replace(/\n\nEvidence kept in[\s\S]*$/, '\n\nThe watch keeps evidence and offers Quarantine when it alerts.')), { parse_mode: 'HTML' });
    }
  } catch (err) {
    await notify(`❌ Security check failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * The prompt for Cursor / Claude Code. Short ones come as a message to copy; long ones (most,
 * because of the log) as a .md file, which drops straight into an editor.
 */
async function sendFixPrompt(incidentId: string): Promise<void> {
  const { loadIncident, fixPrompt } = await import('../diagnose');
  const d = loadIncident(incidentId);
  if (!d) {
    await notify(`Incident \`${incidentId}\` is no longer stored on this server.`);
    return;
  }
  const prompt = fixPrompt(d);
  const hint = `Paste into Cursor, Claude Code or Copilot chat, in the repository of \`${d.evidence.container}\`.\n`
    + `With the Vigil MCP server connected, you can also just ask: "get the fix prompt for incident ${d.id}".`;
  try {
    if (prompt.length <= 3800) {
      await bot.sendMessage(CHAT_ID, `<pre>${escapeHtml(prompt)}</pre>`, { parse_mode: 'HTML' });
    } else {
      await bot.sendDocument(CHAT_ID, Buffer.from(prompt, 'utf8'), {},
        { filename: `vigil-fix-${d.evidence.container}-${d.id}.md`, contentType: 'text/markdown' });
    }
    await notify(hint);
  } catch (err) {
    error('Failed to send fix prompt', err);
  }
}

async function handleDiagnose(container: string): Promise<void> {
  const { investigate, saveIncident, formatTelegram } = await import('../diagnose');
  await notify(`🔎 Investigating \`${container}\`…`);
  try {
    const d = await investigate(container);
    saveIncident(d);
    await notifyIncident(formatTelegram(d), d.id);
  } catch (err) {
    await notify(`❌ ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function handleIncidents(): Promise<void> {
  const { listIncidents } = await import('../diagnose');
  const list = listIncidents(10);
  if (list.length === 0) {
    await notify('No incidents stored on this server.');
    return;
  }
  const lines = list.map((d) => `• \`${d.id}\` ${d.createdAt.slice(0, 16).replace('T', ' ')} — *${d.evidence.container}*: ${d.findings[0]?.title ?? 'no known pattern'}`);
  await notify(`🗂 *Recent incidents*\n${lines.join('\n')}\n\nFix prompt for one: \`/fixprompt <id>\``);
}

async function handleStatus(): Promise<void> {
  const { collect } = await import('../collector');
  const snapshot = await collect();

  const containerLines = snapshot.containers.map(
    (c) => `  ${c.state === 'running' ? '🟢' : '🔴'} ${c.name} — ${c.status}`
  );

  const diskIcon = snapshot.disk.usedPercent >= 85 ? '⚠️' : '✅';
  const memIcon = snapshot.memory.usedPercent >= 90 ? '⚠️' : '✅';
  const nginxIcon = snapshot.nginx.running ? '🟢' : '🔴';

  const healthLines = snapshot.healthChecks.map(
    (h) => `  ${h.healthy ? '🟢' : '🔴'} ${h.url} (${h.statusCode ?? 'no response'})`
  );

  const text =
    `📊 *Vigil Status*\n\n` +
    `*Containers*\n${containerLines.join('\n') || '  none'}\n\n` +
    `${diskIcon} *Disk* — ${snapshot.disk.usedPercent}% used (${snapshot.disk.available} free)\n` +
    `${memIcon} *Memory* — ${snapshot.memory.usedPercent}% used (${snapshot.memory.usedMb}MB / ${snapshot.memory.totalMb}MB)\n` +
    `${nginxIcon} *Nginx* — ${snapshot.nginx.running ? 'running' : 'NOT running'}\n\n` +
    (healthLines.length > 0 ? `*Health Checks*\n${healthLines.join('\n')}` : '');

  await notify(text);
}

async function handleApps(): Promise<void> {
  const { listApps } = await import('../deploy/deployer');
  const apps = listApps();
  const text =
    apps.length > 0
      ? `📦 *Deployable apps:*\n${apps.map((a) => `  • \`${a}\``).join('\n')}`
      : '📦 No apps registered yet.\nAdd one on the server:\n`vigil app add myapp --compose /opt/myapp/docker-compose.yml --service app --image ghcr.io/me/myapp`';
  await notify(text);
}

async function handleHelp(): Promise<void> {
  const text =
    `🤖 *Vigil Commands*\n\n` +
    `Tap a button below or type the command.`;
  await bot.sendMessage(CHAT_ID, withServer(mdToHtml(text)), {
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [{ text: '📊 Status', callback_data: 'cmd:status' }],
        [{ text: '📦 Apps', callback_data: 'cmd:apps' }],
        [{ text: '📈 This month', callback_data: 'cmd:report' }],
        [{ text: '🔐 Security check', callback_data: 'cmd:security' }],
        [{ text: '❓ Help', callback_data: 'cmd:help' }],
      ],
    },
  });
}

async function executeApproval(approvalId: string): Promise<void> {
  const pending = pendingApprovals.get(approvalId);
  if (!pending) {
    await notify(`No pending approval found for ID \`${approvalId}\`.`);
    return;
  }

  clearTimeout(pending.timeoutHandle);
  pendingApprovals.delete(approvalId);

  await notify(`✅ Approved. Running ${pending.commands.length} command(s)...`);

  for (const cmd of pending.commands) {
    if (!isSafeCommand(cmd, true)) {
      await notify(`🚫 Blocked unsafe command: \`${cmd}\``);
      log({ trigger: 'approval', action: cmd, result: 'failed', message: 'Blocked by safety allowlist after approval' });
      continue;
    }

    const result = await execute(cmd, true);
    if (result.success) {
      await notify(`✅ \`${cmd}\` — done`);
      log({ trigger: 'approval', action: cmd, result: 'success', message: pending.message });
    } else {
      await notify(`❌ \`${cmd}\` — failed\n\`${result.error}\``);
      log({ trigger: 'approval', action: cmd, result: 'failed', message: result.error ?? 'unknown error' });
    }
  }
}

async function denyApproval(approvalId: string): Promise<void> {
  const pending = pendingApprovals.get(approvalId);
  if (!pending) {
    await notify(`No pending approval found for ID \`${approvalId}\`.`);
    return;
  }

  clearTimeout(pending.timeoutHandle);
  pendingApprovals.delete(approvalId);

  await notify(`🚫 Denied. No action taken.`);
  log({ trigger: 'approval', action: pending.commands.join(' && '), result: 'denied', message: pending.message });
}

export async function requestApproval(
  approvalId: string,
  commands: string[],
  message: string,
  snapshot: SystemSnapshot
): Promise<void> {
  if (!telegramEnabled) {
    info(`Approval needed but Telegram is not configured, so nothing will run: ${commands.join(' && ')} (${message})`);
    return;
  }
  const text =
    `⚠️ *Approval Required*\n\n` +
    `${message}\n\n` +
    `Commands:\n${commands.map((c) => `\`${c}\``).join('\n')}\n\n` +
    `Auto-denies in ${process.env.APPROVAL_TIMEOUT_MINUTES ?? '10'} minutes.`;

  const timeoutHandle = setTimeout(async () => {
    if (pendingApprovals.has(approvalId)) {
      pendingApprovals.delete(approvalId);
      await notify(`⏱ Approval \`${approvalId}\` timed out — action denied.`);
      log({ trigger: 'approval', action: commands.join(' && '), result: 'timeout', message });
    }
  }, APPROVAL_TIMEOUT_MS);

  pendingApprovals.set(approvalId, {
    id: approvalId,
    commands,
    message,
    snapshot,
    createdAt: new Date(),
    timeoutHandle,
  });

  await bot.sendMessage(CHAT_ID, withServer(mdToHtml(text)), {
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [
          { text: '✅ Approve', callback_data: `approve:${approvalId}` },
          { text: '❌ Deny', callback_data: `deny:${approvalId}` },
        ],
      ],
    },
  });
}

const fromOwner = (chatId: number | string | undefined): boolean =>
  String(chatId ?? '') === CHAT_ID;

bot.onText(/\/status/, (msg) => { if (fromOwner(msg.chat.id)) void handleStatus(); });

bot.onText(/\/apps/, (msg) => { if (fromOwner(msg.chat.id)) void handleApps(); });

bot.onText(/\/help/, (msg) => { if (fromOwner(msg.chat.id)) void handleHelp(); });

bot.onText(/^\/diagnose(?:@\w+)?(?:\s+([a-zA-Z0-9][a-zA-Z0-9_.-]*))?\s*$/, (msg, match) => {
  if (!fromOwner(msg.chat.id)) return;
  if (!match?.[1]) { void notify('Usage: `/diagnose <container>`'); return; }
  void handleDiagnose(match[1]);
});

/** `/report` — this month so far; `/report last` or `/report 2026-11` — a finished month. */
async function handleReport(arg?: string): Promise<void> {
  const { formatReport, loadMonth, monthOf, previousMonth, monthName } = await import('../report');
  const now = new Date();
  const thisMonth = monthOf(now);
  const month = !arg ? thisMonth : arg === 'last' ? previousMonth(thisMonth) : arg;
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    await notify('Usage: `/report` (this month), `/report last`, or `/report 2026-11`');
    return;
  }
  const s = loadMonth(month);
  if (!s) {
    await notify(`No report for ${monthName(month)} — Vigil was not recording on this server then.`);
    return;
  }
  await notify(formatReport(s, { partial: month === thisMonth, now }));
}

bot.onText(/^\/report(?:@\w+)?(?:\s+(last|\d{4}-\d{2}))?\s*$/, (msg, match) => {
  if (fromOwner(msg.chat.id)) void handleReport(match?.[1]);
});

bot.onText(/^\/security(?:@\w+)?\s*$/, (msg) => { if (fromOwner(msg.chat.id)) void handleSecurity(); });

bot.onText(/^\/autoquarantine(?:@\w+)?(?:\s+(on|off))?\s*$/i, async (msg, match) => {
  if (!fromOwner(msg.chat.id)) return;
  const { autoQuarantine, setAutoQuarantine } = await import('../security/settings');
  const want = match?.[1]?.toLowerCase();
  if (want) {
    setAutoQuarantine(want === 'on', 'server');
    const cloud = await import('../cloud');
    if (cloud.cloudEnabled()) void cloud.heartbeat().catch(() => undefined);
  }
  const s = autoQuarantine();
  await notify(s.enabled
    ? '🛑 *Auto-quarantine is ON* — an unmistakable break-in (disguised process, program running from memory, miner) gets its container stopped right away and kept for inspection.\nTurn off: `/autoquarantine off`'
    : '🙋 *Auto-quarantine is OFF* — Vigil alerts with a Quarantine button and you decide.\nTurn on: `/autoquarantine on`');
});

bot.onText(/^\/incidents(?:@\w+)?\s*$/, (msg) => { if (fromOwner(msg.chat.id)) void handleIncidents(); });

bot.onText(/^\/fixprompt(?:@\w+)?\s+([a-z0-9]+)\s*$/, (msg, match) => {
  if (fromOwner(msg.chat.id) && match?.[1]) void sendFixPrompt(match[1]);
});

bot.onText(/\/approve_([a-zA-Z0-9]+)/, async (msg, match) => {
  if (!fromOwner(msg.chat.id)) return;
  const approvalId = match?.[1];
  if (!approvalId) return;
  await executeApproval(approvalId);
});

bot.onText(/\/deny_([a-zA-Z0-9]+)/, async (msg, match) => {
  if (!fromOwner(msg.chat.id)) return;
  const approvalId = match?.[1];
  if (!approvalId) return;
  await denyApproval(approvalId);
});

bot.onText(/\/deploy(?:\s+(.+))?/, async (msg, match) => {
  if (!fromOwner(msg.chat.id)) return;
  const appName = match?.[1]?.trim();

  if (!appName) {
    await notify('Usage: `/deploy <appname>`\nSend `/apps` to see available apps.');
    return;
  }

  const { deploy, listApps } = await import('../deploy/deployer');
  const available = listApps();

  if (!available.includes(appName)) {
    await notify(
      `❌ Unknown app: \`${appName}\`\n` +
      (available.length
        ? `Available: ${available.map((a) => `\`${a}\``).join(', ')}`
        : 'No apps are registered yet. On the server:\n`vigil app add <name> --compose <file> --service <name> --image <image>`')
    );
    return;
  }

  await notify(`🚀 *Deploy triggered*: \`${appName}\`\nStarting pull and restart...`);

  const result = await deploy(appName);

  if (result.success) {
    await notify(`✅ *Deploy succeeded*: \`${appName}\`\nHealthy in ${result.duration}s`);
  } else {
    await notify(`❌ *Deploy failed*: \`${appName}\`\n${result.message}`);
  }
});

bot.on('callback_query', async (query) => {
  if (!fromOwner(query.message?.chat.id)) return;
  const data = query.data ?? '';
  const [prefix, id] = data.includes(':') ? data.split(':') : [data, ''];

  await bot.answerCallbackQuery(query.id);

  if (prefix === 'cmd') {
    if (id === 'status') await handleStatus();
    else if (id === 'apps') await handleApps();
    else if (id === 'help') await handleHelp();
    else if (id === 'report') await handleReport();
    else if (id === 'security') await handleSecurity();
    return;
  }

  if (prefix === 'fixprompt') {
    await sendFixPrompt(id);
    return;
  }

  if (prefix === 'secprompt') {
    await sendSecurityPrompt(id);
    return;
  }

  if (prefix === 'quarantine') {
    const { loadSecurityIncident, quarantine } = await import('../security');
    const incident = loadSecurityIncident(id);
    if (!incident) {
      await notify(`Security incident \`${id}\` is no longer stored on this server.`);
      return;
    }
    await bot.editMessageReplyMarkup(
      { inline_keyboard: [[{ text: '🧑‍💻 Fix prompt', callback_data: `secprompt:${id}` }]] },
      { chat_id: query.message!.chat.id, message_id: query.message!.message_id },
    ).catch(() => undefined);
    const r = await quarantine(incident.container, 'operator');
    await notify(r.message);
    return;
  }

  if (prefix === 'approve') {
    await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: query.message!.chat.id, message_id: query.message!.message_id });
    await executeApproval(id);
  } else if (prefix === 'deny') {
    await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: query.message!.chat.id, message_id: query.message!.message_id });
    await denyApproval(id);
  }
});

setupBackupCommands(bot);
setupUpdateCommands(bot, telegramEnabled);

info(telegramEnabled ? 'Telegram bot is listening for commands...' : 'Telegram is not configured (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID); running without it');
