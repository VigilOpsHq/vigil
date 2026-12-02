/**
 * The monthly report: what happened to this server in a calendar month — downtime of each
 * site, container and the port-80 proxy, backups, fixes Vigil ran, alerts it sent, deploys.
 *
 * Downtime is measured from the watch loop's own samples: the time between two polls counts as
 * down when the later poll found the target down. Gaps longer than a few polls (Vigil itself
 * was stopped) count as unwatched, not as up or down.
 *
 * One small JSON file per month under BACKUP_DIR/reports, rewritten after every poll, so a
 * restart of Vigil keeps the month so far.
 */
import fs from 'fs';
import path from 'path';
import { SystemSnapshot, AuditEntry } from '../types';
import { isOneOffJob } from '../rules/containers';
import { SERVER_NAME } from '../server-name';
import { error, onAudit } from '../logger';

export type TargetKind = 'site' | 'container' | 'proxy';

export interface TargetStats {
  kind: TargetKind;
  downMs: number;
  outages: number;
  longestMs: number;
  /** Set while the target is down: when this outage started. */
  downSince?: string;
  /** Watched time, so a container added mid-month is not reported against the whole month. */
  watchedMs: number;
}

export interface BackupStats {
  ok: number;
  failed: number;
  bytes: number;
  byContainer: Record<string, { ok: number; failed: number; lastOk?: string }>;
  failures: { at: string; container: string; error: string }[];
}

export interface MonthStats {
  month: string;
  server: string;
  firstSample?: string;
  lastSample?: string;
  watchedMs: number;
  targets: Record<string, TargetStats>;
  backups: BackupStats;
  fixes: { ok: number; failed: number; byCommand: Record<string, number> };
  approvals: { asked: number; approved: number; denied: number; timedOut: number };
  alerts: number;
  diagnoses: Record<string, number>;
  deploys: { ok: number; failed: number; byApp: Record<string, number> };
  peaks: { diskPercent: number; memoryPercent: number };
  security: { alerts: Record<string, number>; quarantined: string[] };
}

const MAX_FAILURES_KEPT = 20;

export function reportDir(): string {
  return path.join(process.env.BACKUP_DIR ?? '/var/backups/vigil', 'reports');
}

/** "2026-11" for a date, in the server's local time (the month the operator lives in). */
export function monthOf(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

export function previousMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

export function emptyMonth(month: string): MonthStats {
  return {
    month, server: SERVER_NAME, watchedMs: 0, targets: {},
    backups: { ok: 0, failed: 0, bytes: 0, byContainer: {}, failures: [] },
    fixes: { ok: 0, failed: 0, byCommand: {} },
    approvals: { asked: 0, approved: 0, denied: 0, timedOut: 0 },
    alerts: 0, diagnoses: {}, deploys: { ok: 0, failed: 0, byApp: {} },
    peaks: { diskPercent: 0, memoryPercent: 0 },
    security: { alerts: {}, quarantined: [] },
  };
}

const fileFor = (month: string) => path.join(reportDir(), `${month}.json`);

export function loadMonth(month: string): MonthStats | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(fileFor(month), 'utf8')) as MonthStats;
    // Files from an older version may lack newer sections.
    return { ...emptyMonth(month), ...parsed };
  } catch {
    return null;
  }
}

function save(stats: MonthStats): void {
  try {
    fs.mkdirSync(reportDir(), { recursive: true });
    const file = fileFor(stats.month);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(stats, null, 2));
    fs.renameSync(`${file}.tmp`, file);
  } catch (err) {
    error('[report] Could not save monthly stats', err);
  }
}

// ── Recording ────────────────────────────────────────────────────────────────

let lastMonth: string | null = null;
let lastSampleAt: number | null = null;

/**
 * This month's stats, read from disk every time: backups and deploys started from the CLI run
 * in another process and write the same file.
 */
function stats(now: Date): MonthStats {
  const month = monthOf(now);
  const existing = loadMonth(month);
  const s = existing ?? emptyMonth(month);

  // The first write of a new month: carry ongoing outages over, so one that spans midnight on
  // the 1st shows in both months.
  if (!existing && lastMonth && lastMonth !== month) {
    for (const [name, t] of Object.entries(loadMonth(lastMonth)?.targets ?? {})) {
      if (!t.downSince) continue;
      s.targets[name] = { kind: t.kind, downMs: 0, outages: 1, longestMs: 0, watchedMs: 0, downSince: now.toISOString() };
    }
  }
  lastMonth = month;
  return s;
}

/** What the snapshot says is up or down, by report name. */
export function targetsIn(snapshot: SystemSnapshot): { name: string; kind: TargetKind; down: boolean }[] {
  const out: { name: string; kind: TargetKind; down: boolean }[] = [];
  for (const h of snapshot.healthChecks) out.push({ name: h.url, kind: 'site', down: !h.healthy });
  out.push({ name: 'port 80', kind: 'proxy', down: !snapshot.nginx.running });
  for (const c of snapshot.containers) {
    if (isOneOffJob(c)) continue;
    const down = c.state === 'restarting' || c.state === 'exited' || c.state === 'dead';
    out.push({ name: c.name, kind: 'container', down });
  }
  return out;
}

/** Called once per poll. */
export function recordSnapshot(snapshot: SystemSnapshot, pollMs: number, now = new Date()): void {
  const s = stats(now);
  const t = now.getTime();
  // The first sample after a start, or after Vigil was down for a while, has no known interval.
  const gap = lastSampleAt === null ? 0 : t - lastSampleAt;
  const dt = gap > 0 && gap <= pollMs * 3 ? gap : 0;
  lastSampleAt = t;

  s.firstSample ??= now.toISOString();
  s.lastSample = now.toISOString();
  s.watchedMs += dt;
  s.peaks.diskPercent = Math.max(s.peaks.diskPercent, snapshot.disk.usedPercent || 0);
  s.peaks.memoryPercent = Math.max(s.peaks.memoryPercent, snapshot.memory.usedPercent || 0);

  for (const { name, kind, down } of targetsIn(snapshot)) {
    const target = s.targets[name] ??= { kind, downMs: 0, outages: 0, longestMs: 0, watchedMs: 0 };
    target.watchedMs += dt;
    if (down) {
      target.downMs += dt;
      if (!target.downSince) {
        target.downSince = now.toISOString();
        target.outages++;
      }
      target.longestMs = Math.max(target.longestMs, t - new Date(target.downSince).getTime());
    } else if (target.downSince) {
      delete target.downSince;
    }
  }
  save(s);
}

export function recordBackup(container: string, ok: boolean, detail: { bytes?: number; error?: string } = {}, now = new Date()): void {
  const s = stats(now);
  const per = s.backups.byContainer[container] ??= { ok: 0, failed: 0 };
  if (ok) {
    s.backups.ok++;
    s.backups.bytes += detail.bytes ?? 0;
    per.ok++;
    per.lastOk = now.toISOString();
  } else {
    s.backups.failed++;
    per.failed++;
    s.backups.failures.push({ at: now.toISOString(), container, error: (detail.error ?? 'unknown').slice(0, 200) });
    s.backups.failures = s.backups.failures.slice(-MAX_FAILURES_KEPT);
  }
  save(s);
}

/** Every audit log entry: fixes, approvals, alerts, deploys, diagnoses. */
export function recordAudit(entry: AuditEntry, now = new Date(entry.timestamp)): void {
  const s = stats(now);
  const action = entry.action ?? '';
  const deploy = /^deploy (.+)$/.exec(action)?.[1];

  if (entry.ruleId === 'security') {
    const quarantined = /^quarantine (.+)$/.exec(action)?.[1];
    if (quarantined && entry.result === 'success') s.security.quarantined.push(quarantined);
    else if (entry.result === 'alert') {
      const name = entry.message.split(':')[0];
      s.security.alerts[name] = (s.security.alerts[name] ?? 0) + 1;
    }
  } else if (deploy) {
    if (entry.result === 'success') { s.deploys.ok++; s.deploys.byApp[deploy] = (s.deploys.byApp[deploy] ?? 0) + 1; }
    else if (entry.result === 'failed') s.deploys.failed++;
  } else if (entry.result === 'pending_approval') {
    s.approvals.asked++;
  } else if (entry.result === 'denied') {
    s.approvals.denied++;
  } else if (entry.result === 'timeout') {
    s.approvals.timedOut++;
  } else if (entry.result === 'alert') {
    if (entry.ruleId === 'diagnose') {
      const name = entry.message.split(':')[0];
      s.diagnoses[name] = (s.diagnoses[name] ?? 0) + 1;
    } else {
      s.alerts++;
    }
  } else if (action && (entry.result === 'success' || entry.result === 'failed')) {
    if (entry.trigger === 'approval' && entry.result === 'success') s.approvals.approved++;
    if (entry.result === 'success') s.fixes.ok++; else s.fixes.failed++;
    s.fixes.byCommand[action] = (s.fixes.byCommand[action] ?? 0) + 1;
  }
  save(s);
}

onAudit((entry) => recordAudit(entry));

/** Test hook. */
export function resetReportState(): void {
  lastMonth = null;
  lastSampleAt = null;
}

// ── Formatting ───────────────────────────────────────────────────────────────

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export function monthName(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return `${MONTHS[m - 1]} ${y}`;
}

export function duration(ms: number): string {
  const mins = Math.round(ms / 60_000);
  if (mins < 1) return 'under a minute';
  const d = Math.floor(mins / 1440), h = Math.floor((mins % 1440) / 60), m = mins % 60;
  return [d && `${d}d`, h && `${h}h`, m && !d && `${m}m`].filter(Boolean).join(' ');
}

export function uptimePercent(t: TargetStats): number {
  if (t.watchedMs <= 0) return 100;
  return Math.max(0, 100 * (1 - t.downMs / t.watchedMs));
}

const pct = (n: number) => (n >= 99.995 ? '100%' : `${n.toFixed(2)}%`);
const shortDate = (iso: string) => {
  const d = new Date(iso);
  return `${MONTHS[d.getMonth()].slice(0, 3)} ${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
const bytes = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round(n / 1e3)} KB`);
const host = (url: string) => url.replace(/^https?:\/\//, '').replace(/\/$/, '');

function daysIn(month: string): number {
  const [y, m] = month.split('-').map(Number);
  return new Date(y, m, 0).getDate();
}

/** The report as a Telegram message (Vigil's *bold* / `code` markdown). */
export function formatReport(s: MonthStats, opts: { partial?: boolean; now?: Date } = {}): string {
  const lines: string[] = [];
  const title = opts.partial ? `${monthName(s.month)} so far` : monthName(s.month);
  lines.push(`📊 *Monthly report — ${title}*`);

  const monthMs = (opts.partial
    ? (opts.now ?? new Date()).getTime() - new Date(`${s.month}-01T00:00:00`).getTime()
    : daysIn(s.month) * 86_400_000);
  const coverage = monthMs > 0 ? Math.min(100, (100 * s.watchedMs) / monthMs) : 0;
  lines.push(`Watched for ${duration(s.watchedMs)}${coverage < 99 ? ` (${Math.round(coverage)}% of the ${opts.partial ? 'time so far' : 'month'} — Vigil was not running the rest)` : ''}.`);

  const targets = Object.entries(s.targets);
  const sites = targets.filter(([, t]) => t.kind === 'site');
  const proxy = targets.filter(([, t]) => t.kind === 'proxy');
  const containers = targets.filter(([, t]) => t.kind === 'container');
  const icon = (t: TargetStats) => (t.downMs === 0 && !t.downSince ? '🟢' : uptimePercent(t) >= 99.5 ? '🟡' : '🔴');
  const detail = (t: TargetStats) => (t.outages === 0 ? '' :
    ` — ${t.outages} outage${t.outages === 1 ? '' : 's'}, ${duration(t.downMs)} down${t.outages > 1 ? `, longest ${duration(t.longestMs)}` : ''}${t.downSince ? ' (still down)' : ''}`);

  if (sites.length + proxy.length > 0) {
    lines.push('', '*Uptime*');
    for (const [name, t] of [...sites, ...proxy]) {
      lines.push(`${icon(t)} ${t.kind === 'proxy' ? 'Proxy (port 80)' : host(name)} — ${pct(uptimePercent(t))}${detail(t)}`);
    }
  }

  if (containers.length > 0) {
    const troubled = containers.filter(([, t]) => t.outages > 0).sort((a, b) => b[1].downMs - a[1].downMs);
    lines.push('', `*Containers* (${containers.length})`);
    if (troubled.length === 0) lines.push('🟢 None went down.');
    for (const [name, t] of troubled) lines.push(`${icon(t)} ${name} — ${pct(uptimePercent(t))}${detail(t)}`);
    if (troubled.length > 0 && troubled.length < containers.length) {
      lines.push(`🟢 The other ${containers.length - troubled.length} stayed up.`);
    }
  }

  const b = s.backups;
  lines.push('', '*Backups*');
  if (b.ok + b.failed === 0) {
    lines.push('⚠️ No backups ran. Schedule one with `/schedule <container> daily`.');
  } else {
    lines.push(`${b.failed ? '⚠️' : '✅'} ${b.ok} done${b.failed ? `, ${b.failed} failed` : ''} — ${bytes(b.bytes)} written`);
    for (const [name, c] of Object.entries(b.byContainer)) {
      lines.push(`• ${name}: ${c.ok} ok${c.failed ? `, ${c.failed} failed` : ''}${c.lastOk ? ` · last ${shortDate(c.lastOk)}` : ' · *none succeeded*'}`);
    }
    for (const f of b.failures.slice(-3)) lines.push(`  ❌ ${shortDate(f.at)} ${f.container}: ${f.error}`);
  }

  const did: string[] = [];
  const fixes = s.fixes.ok + s.fixes.failed;
  if (fixes) {
    const top = Object.entries(s.fixes.byCommand).sort((a, b2) => b2[1] - a[1]).slice(0, 3)
      .map(([cmd, n]) => `\`${cmd}\` ×${n}`).join(', ');
    did.push(`🔧 ${fixes} fix${fixes === 1 ? '' : 'es'} run (${s.fixes.ok} worked${s.fixes.failed ? `, ${s.fixes.failed} failed` : ''}): ${top}`);
  }
  if (s.approvals.asked) {
    did.push(`🙋 ${s.approvals.asked} asked for approval — ${s.approvals.approved} approved, ${s.approvals.denied} denied, ${s.approvals.timedOut} timed out`);
  }
  const diag = Object.entries(s.diagnoses).sort((a, b2) => b2[1] - a[1]);
  if (diag.length) did.push(`🔎 Diagnosed: ${diag.map(([n, c]) => `${n} ×${c}`).join(', ')}`);
  if (s.alerts) did.push(`🚨 ${s.alerts} alert${s.alerts === 1 ? '' : 's'} sent`);
  if (s.deploys.ok + s.deploys.failed) {
    const apps = Object.entries(s.deploys.byApp).map(([a, n]) => `${a} ×${n}`).join(', ');
    did.push(`🚀 ${s.deploys.ok} deploy${s.deploys.ok === 1 ? '' : 's'}${s.deploys.failed ? `, ${s.deploys.failed} failed` : ''}${apps ? ` (${apps})` : ''}`);
  }
  const sec = Object.entries(s.security.alerts);
  lines.push('', '*Security*');
  if (sec.length === 0 && s.security.quarantined.length === 0) lines.push('🔐 No signs of a break-in.');
  else {
    lines.push(`🚨 Signs of a break-in: ${sec.map(([n, c]) => `${n}${c > 1 ? ` ×${c}` : ''}`).join(', ')}`);
    if (s.security.quarantined.length) lines.push(`🛑 Quarantined: ${[...new Set(s.security.quarantined)].join(', ')}`);
  }

  lines.push('', '*What Vigil did*', ...(did.length ? did : ['Nothing needed doing.']));

  lines.push('', `*Peaks* — disk ${s.peaks.diskPercent}%, memory ${s.peaks.memoryPercent}%`);
  return lines.join('\n');
}

// ── Sending ──────────────────────────────────────────────────────────────────

const SENT_FILE = () => path.join(reportDir(), 'sent.json');

function lastSent(): string | null {
  try {
    return (JSON.parse(fs.readFileSync(SENT_FILE(), 'utf8')) as { month?: string }).month ?? null;
  } catch {
    return null;
  }
}

function markSent(month: string): void {
  try {
    fs.mkdirSync(reportDir(), { recursive: true });
    fs.writeFileSync(SENT_FILE(), JSON.stringify({ month, at: new Date().toISOString() }));
  } catch (err) {
    error('[report] Could not record the sent report', err);
  }
}

/** The month whose report is due now, or null. Exported for tests. */
export function dueMonth(now: Date, sent: string | null, hasData: (month: string) => boolean): string | null {
  const due = previousMonth(monthOf(now));
  if (sent && sent >= due) return null;
  return hasData(due) ? due : null;
}

/**
 * Sends last month's report once, early on the 1st (or at the first chance after, if Vigil was
 * down then). Checks every 30 minutes.
 */
export function startReportScheduler(send: (text: string) => Promise<void>): void {
  if (/^(0|false|off|no)$/i.test(process.env.MONTHLY_REPORT ?? '')) return;
  const check = async () => {
    const month = dueMonth(new Date(), lastSent(), (m) => loadMonth(m) !== null);
    if (!month) return;
    const s = loadMonth(month);
    if (!s) return;
    markSent(month);
    await send(formatReport(s));
  };
  setTimeout(() => { void check().catch((err) => error('[report] Monthly report failed', err)); }, 60_000);
  setInterval(() => { void check().catch((err) => error('[report] Monthly report failed', err)); }, 30 * 60_000);
}
