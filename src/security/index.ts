/**
 * The security watch: every few minutes, look inside each running container for signs of a
 * break-in (see detect.ts). On a finding, keep the evidence, alert once with a Quarantine button
 * and a fix prompt, and — only when the operator opted in — quarantine on its own.
 *
 * Quarantine = stop the container and turn its restart policy off, keeping it (and its files)
 * for inspection. Nothing is deleted.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import {
  DiffEntry, Finding, Proc, Severity, classifyDiff, classifyProcesses, dropCandidates,
  overall, parseDiff, parseTop, quarantineWorthy,
} from './detect';
import { shouldAlert } from '../memory';
import { log, info, error } from '../logger';
import { SERVER_NAME } from '../server-name';
import { autoQuarantine as autoQuarantineSetting } from './settings';

const run = promisify(execFile);
const docker = async (args: string[], timeout = 30_000): Promise<string> =>
  (await run('docker', args, { timeout, maxBuffer: 64 * 1024 * 1024 })).stdout;

export interface SecurityIncident {
  id: string;
  createdAt: string;
  server: string;
  container: string;
  image: string;
  severity: Severity;
  findings: Finding[];
  evidenceDir: string;
  quarantined?: string;
}

export interface ScanHit {
  incident: SecurityIncident;
  procs: Proc[];
  diff: DiffEntry[];
}

export interface ScanResult {
  scanned: number;
  hits: ScanHit[];
  /** Whether Vigil can see host processes (needed for the from-memory check). */
  hostProcesses: boolean;
}

const list = (name: string) => (process.env[name] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const minutes = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return (Number.isFinite(n) && n > 0 ? n : fallback) * 60_000;
};

export const securityDir = () => path.join(process.env.BACKUP_DIR ?? '/var/backups/vigil', 'security');
const SELF = /(^|\/)vigil$/;
const SELF_IMAGE = /vigilops\/vigil/;

/** Paths per container that are allowed to change: SECURITY_IGNORE_PATHS=app:/data,worker:/cache */
function ignoredPaths(container: string): string[] {
  return list('SECURITY_IGNORE_PATHS').flatMap((entry) => {
    const i = entry.indexOf(':');
    return i > 0 && entry.slice(0, i) === container ? [entry.slice(i + 1)] : [];
  });
}

// ── Looking ──────────────────────────────────────────────────────────────────

/** True when /proc here is the host's (Vigil runs with `pid: host`). */
export function hostProcVisible(): boolean {
  try {
    // PID 1 is the host's init only when Vigil shares the host's process namespace.
    return /^(systemd|init)$/.test(fs.readFileSync('/proc/1/comm', 'utf8').trim());
  } catch {
    return false;
  }
}

function exeTargets(procs: Proc[]): Map<number, string | null> {
  const out = new Map<number, string | null>();
  for (const p of procs) {
    try { out.set(p.pid, fs.readlinkSync(`/proc/${p.pid}/exe`)); } catch { out.set(p.pid, null); }
  }
  return out;
}

async function executables(container: string, candidates: string[]): Promise<string[]> {
  if (candidates.length === 0) return [];
  try {
    const script = 'for f in "$@"; do [ -f "$f" ] && [ -x "$f" ] && echo "$f"; done; true';
    const out = await docker(['exec', container, 'sh', '-c', script, 'sh', ...candidates], 15_000);
    return out.split('\n').map((s) => s.trim()).filter(Boolean);
  } catch {
    return []; // no shell in the image (distroless): nothing to check with
  }
}

/** Containers at or over this CPU % since when, across scans. */
const hotSince = new Map<string, number>();

async function cpuFindings(names: string[]): Promise<Map<string, Finding>> {
  const out = new Map<string, Finding>();
  const threshold = Number(process.env.SECURITY_CPU_PERCENT ?? 90);
  const sustainedMs = minutes('SECURITY_CPU_MINUTES', 120);
  try {
    const stats = await docker(['stats', '--no-stream', '--format', '{{.Name}} {{.CPUPerc}}'], 60_000);
    const now = Date.now();
    const seen = new Set<string>();
    for (const line of stats.split('\n')) {
      const [name, pct] = line.trim().split(/\s+/);
      if (!name || !names.includes(name)) continue;
      seen.add(name);
      if (parseFloat(pct) >= threshold) {
        const since = hotSince.get(name) ?? now;
        hotSince.set(name, since);
        if (now - since >= sustainedMs) {
          out.set(name, {
            code: 'sustained-cpu', severity: 'medium',
            title: `At ${pct} CPU for ${Math.round((now - since) / 60_000)} minutes`,
            detail: 'Miners keep a CPU busy all the time; most apps do not.',
          });
        }
      } else {
        hotSince.delete(name);
      }
    }
    for (const name of [...hotSince.keys()]) if (!seen.has(name)) hotSince.delete(name);
  } catch (err) {
    error('[security] docker stats failed', err);
  }
  return out;
}

interface Running { id: string; name: string; image: string }

async function runningContainers(): Promise<Running[]> {
  const out = await docker(['ps', '--format', '{{.ID}}\t{{.Names}}\t{{.Image}}']);
  const skip = list('SECURITY_IGNORE_CONTAINERS');
  return out.split('\n').map((l) => l.split('\t')).filter((p) => p.length === 3)
    .map(([id, name, image]) => ({ id, name, image }))
    .filter((c) => !SELF.test(c.name) && !SELF_IMAGE.test(c.image) && !skip.includes(c.name));
}

/** All findings for one container. */
export async function inspectContainer(c: Running, hostProc: boolean, cpu?: Finding): Promise<{ findings: Finding[]; procs: Proc[]; diff: DiffEntry[] }> {
  let procs: Proc[] = [];
  let diff: DiffEntry[] = [];
  try {
    procs = parseTop(await docker(['top', c.name, '-eo', 'pid,ppid,user,etimes,pcpu,rss,comm,args']));
  } catch (err) {
    error(`[security] docker top ${c.name} failed`, err);
  }
  try {
    diff = parseDiff(await docker(['diff', c.name], 60_000));
  } catch (err) {
    error(`[security] docker diff ${c.name} failed`, err);
  }

  // Docker creates the directory a volume is mounted on, and `docker diff` lists it as added.
  let mounts: string[] = [];
  try {
    mounts = (await docker(['inspect', '--format', '{{range .Mounts}}{{println .Destination}}{{end}}', c.name]))
      .split('\n').map((m) => m.trim()).filter(Boolean);
  } catch { /* none known */ }
  const ignore = [...ignoredPaths(c.name), ...mounts];

  const findings = [
    ...classifyProcesses(procs, hostProc ? exeTargets(procs) : new Map()),
    ...classifyDiff(diff, ignore),
  ];
  const dropped = await executables(c.name, dropCandidates(diff).filter((p) => !ignore.some((i) => p === i || p.startsWith(`${i}/`))));
  if (dropped.length) {
    findings.push({
      code: 'new-executable', severity: 'high',
      title: `New program${dropped.length > 1 ? 's' : ''} dropped in a temp folder`,
      detail: dropped.join(', '), paths: dropped,
    });
  }
  if (cpu) findings.push(cpu);
  return { findings, procs, diff };
}

// ── Evidence and quarantine ──────────────────────────────────────────────────

const MAX_EVIDENCE_FILE = 20 * 1024 * 1024;

async function keepEvidence(dir: string, c: Running, procs: Proc[], diff: DiffEntry[], findings: Finding[]): Promise<void> {
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true, mode: 0o700 });
  const write = (name: string, text: string) => fs.writeFileSync(path.join(dir, name), text, { mode: 0o600 });
  write('processes.txt', procs.map((p) => `${p.pid}\t${p.ppid}\t${p.user}\t${p.etimes}s\t${p.cpu}%\t${p.rssKb}KB\t${p.args}`).join('\n'));
  write('docker-diff.txt', diff.map((d) => `${d.kind} ${d.path}`).join('\n'));
  try { write('inspect.json', await docker(['inspect', c.name])); } catch { /* best effort */ }
  try {
    const { stdout, stderr } = await run('docker', ['logs', '--tail', '5000', '--timestamps', c.name], { maxBuffer: 64 * 1024 * 1024 });
    write('container.log', stdout + stderr);
  } catch { /* best effort */ }

  // The suspicious files themselves, made unreadable and unrunnable.
  for (const p of [...new Set(findings.flatMap((f) => f.paths ?? []))].slice(0, 20)) {
    const dest = path.join(dir, 'files', p.replace(/^\//, '').replace(/\//g, '_'));
    try {
      const { stdout } = await run('docker', ['exec', c.name, 'sh', '-c', 'wc -c < "$1"', 'sh', p], { timeout: 10_000 });
      if (Number(stdout.trim()) > MAX_EVIDENCE_FILE) continue;
    } catch { /* no shell: try the copy anyway */ }
    try {
      await run('docker', ['cp', `${c.name}:${p}`, dest], { timeout: 60_000 });
      fs.chmodSync(dest, 0o000);
    } catch { /* gone, or a directory */ }
  }
}

function saveIncident(incident: SecurityIncident): void {
  fs.mkdirSync(incident.evidenceDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(incident.evidenceDir, 'incident.json'), JSON.stringify(incident, null, 2), { mode: 0o600 });
}

export function loadSecurityIncident(id: string): SecurityIncident | null {
  if (!/^[a-z0-9-]+$/.test(id)) return null;
  try {
    const dir = fs.readdirSync(securityDir()).find((d) => d.endsWith(`-${id}`));
    return dir ? JSON.parse(fs.readFileSync(path.join(securityDir(), dir, 'incident.json'), 'utf8')) : null;
  } catch {
    return null;
  }
}

/** Stop the container and keep it stopped. Its files stay for inspection. */
export async function quarantine(container: string, by: 'operator' | 'auto'): Promise<{ ok: boolean; message: string }> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(container) || SELF.test(container)) {
    return { ok: false, message: `Refusing to quarantine "${container}".` };
  }
  try {
    await docker(['update', '--restart=no', container]);
    await docker(['stop', container], 60_000);
    log({ trigger: by === 'auto' ? 'rule' : 'approval', ruleId: 'security', action: `quarantine ${container}`, result: 'success', message: `${container} stopped and kept for inspection` });
    return { ok: true, message: `🛑 *${container}* is stopped and will not restart. Its files are kept for inspection — remove it once a patched image is deployed.` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log({ trigger: by === 'auto' ? 'rule' : 'approval', ruleId: 'security', action: `quarantine ${container}`, result: 'failed', message: msg });
    return { ok: false, message: `❌ Could not quarantine ${container}: ${msg}` };
  }
}

// ── Messages ─────────────────────────────────────────────────────────────────

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The Telegram alert, as HTML. */
export function formatAlert(i: SecurityIncident): string {
  const head = i.severity === 'high' ? '🚨 <b>Possible break-in</b>' : '⚠️ <b>Suspicious activity</b>';
  const lines = [
    `${head} in <b>${esc(i.container)}</b>`,
    `<code>${esc(i.image)}</code>`,
    '',
    ...i.findings.map((f) => `• <b>${esc(f.title)}</b>\n  ${esc(f.detail.slice(0, 300))}`),
    '',
    `Evidence kept in <code>${esc(i.evidenceDir)}</code>`,
  ];
  if (i.quarantined) lines.push('', `🛑 Quarantined automatically: the container is stopped and will not restart.`);
  else if (i.severity === 'high') lines.push('', 'Quarantine stops it and keeps it for inspection. A restart alone would bring the same hole back.');
  return lines.join('\n').slice(0, 4000);
}

/** Instructions for a coding agent: close the hole in the app, then contain the container. */
export function securityPrompt(i: SecurityIncident): string {
  return [
    `# Security incident in container \`${i.container}\``,
    '',
    `Server: ${i.server}. Image: \`${i.image}\`. Detected: ${i.createdAt}. Vigil incident ${i.id}.`,
    '',
    '## What Vigil found',
    ...i.findings.map((f) => `- **${f.title}** — ${f.detail}`),
    '',
    `Evidence (process list, changed files, logs, copies of the dropped files) is on the server in \`${i.evidenceDir}\`.`,
    '',
    '## What to do in this repository',
    '1. Find how the attacker got in. The usual cause is an outdated framework or dependency with a known remote-code-execution bug. Run the package manager\'s audit (`npm audit --omit=dev`, `composer audit`, `pip-audit`, `bundle audit`) and upgrade until it is clean — in particular the web framework (Next.js, Laravel, Express, Django, Rails…). Check the container log in the evidence for the first unusual request or error.',
    '2. Look for code an attacker could have used: shell commands built from request input, file uploads that end up executable, deserialisation of untrusted data, exposed debug or admin endpoints.',
    '3. Make the container hard to abuse even if a new bug appears. In the Dockerfile, run as an unprivileged user (`USER node`, `USER www-data`…). In docker-compose:',
    '```yaml',
    '    read_only: true',
    '    tmpfs:',
    '      - /tmp:size=64m,noexec,nosuid',
    '    user: "1000:1000"',
    '    cap_drop: [ALL]',
    '    security_opt:',
    '      - no-new-privileges:true',
    '    mem_limit: 512m',
    '    cpus: 1.0',
    '    pids_limit: 200',
    '```',
    '   Add a tmpfs for any directory the app must write to (a framework cache, uploads go to a volume).',
    '4. Treat every secret the container could read as leaked: rotate API keys, database passwords and tokens in its environment and files.',
    '5. Build and deploy the fixed image, then remove the quarantined container.',
  ].join('\n');
}

// ── The scan ─────────────────────────────────────────────────────────────────

export async function scan(): Promise<ScanResult> {
  const hostProc = hostProcVisible();
  const containers = await runningContainers();
  const cpu = await cpuFindings(containers.map((c) => c.name));
  const hits: ScanHit[] = [];

  for (const c of containers) {
    const { findings, procs, diff } = await inspectContainer(c, hostProc, cpu.get(c.name));
    const severity = overall(findings);
    if (!severity) continue;
    const id = crypto.randomBytes(3).toString('hex');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    hits.push({
      incident: {
        id, createdAt: new Date().toISOString(), server: SERVER_NAME, container: c.name, image: c.image,
        severity, findings, evidenceDir: path.join(securityDir(), `${stamp}-${c.name}-${id}`),
      },
      procs, diff,
    });
  }
  return { scanned: containers.length, hits, hostProcesses: hostProc };
}

/** Same container, same kinds of finding → the same alert. */
const alertKey = (i: SecurityIncident) => `security:${i.container}:${[...new Set(i.findings.map((f) => f.code))].sort().join(',')}`;

export interface SecurityNotifier {
  alert: (html: string, incidentId: string, container: string, offerQuarantine: boolean) => Promise<void>;
  text: (markdown: string) => Promise<void>;
}

async function scanAndRespond(notify: SecurityNotifier): Promise<void> {
  const result = await scan();
  const repeatMs = minutes('SECURITY_ALERT_REPEAT_MINUTES', 360);
  const autoQuarantine = autoQuarantineSetting().enabled;

  for (const { incident: record, procs, diff } of result.hits) {
    if (!shouldAlert(alertKey(record), repeatMs)) continue;
    try {
      await keepEvidence(record.evidenceDir, { id: '', name: record.container, image: record.image }, procs, diff, record.findings);
    } catch (err) {
      error(`[security] Could not keep evidence for ${record.container}`, err);
    }

    if (autoQuarantine && quarantineWorthy(record.findings)) {
      const q = await quarantine(record.container, 'auto');
      if (q.ok) record.quarantined = new Date().toISOString();
    }
    saveIncident(record);
    log({ trigger: 'rule', ruleId: 'security', result: 'alert', message: `${record.container}: ${record.findings.map((f) => f.title).join('; ')}` });
    await notify.alert(formatAlert(record), record.id, record.container, !record.quarantined && record.severity === 'high');
  }
}

let limitedNoticeSent = false;

export function startSecurityWatch(notify: SecurityNotifier): void {
  if (/^(0|false|off|no)$/i.test(process.env.SECURITY ?? '')) {
    info('[security] Security watch is off (SECURITY=off)');
    return;
  }
  if (process.platform !== 'linux') return;
  const every = minutes('SECURITY_SCAN_MINUTES', 5);
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await scanAndRespond(notify);
      if (!hostProcVisible() && !limitedNoticeSent) {
        limitedNoticeSent = true;
        info('[security] Host processes are not visible (add `pid: host` to Vigil\'s docker-compose.yml): programs running from memory cannot be detected');
      }
    } catch (err) {
      error('[security] Scan failed', err);
    } finally {
      busy = false;
    }
  };
  info(`[security] Watching containers for signs of a break-in every ${Math.round(every / 60_000)} min on ${os.hostname()}`);
  setTimeout(() => { void tick(); }, 90_000);
  setInterval(() => { void tick(); }, every);
}
