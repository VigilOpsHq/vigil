/**
 * Signs that a container has been broken into, read from what Docker already exposes: the
 * processes (`docker top`), the files changed since the image (`docker diff`) and CPU use.
 *
 * Tuned on a real case (Dec 2026, a Next.js 15.2.4 site): an attacker got code execution through
 * the app, dropped `/lrt`, `/let` and `/d53` into the container, replaced its crontab, and ran
 * XMRig from memory under the name `[kswapd0]` for weeks at 100% CPU.
 *
 * Everything here is pure, so it is tested without Docker. Rules stay quiet on ordinary apps:
 * a shell started by a web server, or a file in /tmp, is normal and is not reported on its own.
 */

export type Severity = 'high' | 'medium';

export interface Finding {
  code:
    | 'fake-kernel-thread' | 'fileless-process' | 'miner-process' | 'reverse-shell'
    | 'network-tool-from-server' | 'known-bad-address'
    | 'persistence-file' | 'new-root-file' | 'new-executable'
    | 'sustained-cpu';
  severity: Severity;
  title: string;
  detail: string;
  /** Files worth keeping as evidence. */
  paths?: string[];
  pid?: number;
}

export interface Proc {
  pid: number;
  ppid: number;
  user: string;
  /** Seconds since the process started. */
  etimes: number;
  cpu: number;
  rssKb: number;
  comm: string;
  args: string;
}

/** Parses `docker top <c> -eo pid,ppid,user,etimes,pcpu,rss,comm,args`. */
export function parseTop(output: string): Proc[] {
  return output.split('\n').slice(1).map((line) => line.trim()).filter(Boolean).flatMap((line) => {
    const m = /^(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line);
    if (!m) return [];
    return [{
      pid: Number(m[1]), ppid: Number(m[2]), user: m[3], etimes: Number(m[4]),
      cpu: Number(m[5]), rssKb: Number(m[6]), comm: m[7], args: m[8] || m[7],
    }];
  });
}

const MINER = /\b(xmrig|xmr-stak|minerd|cpuminer|kdevtmpfsi|kinsing|nanominer|lolminer|phoenixminer|nbminer|srbminer|teamredminer|ccminer|cgminer|bfgminer|t-rex)\b|stratum\+(tcp|ssl):\/\/|--donate-level|--coin[= ]monero|\brandomx\b/i;
const REVERSE_SHELL = /\/dev\/tcp\/|\b(nc|ncat|netcat)\b.*\s-e\s|\bsocat\b.*exec:|\b(sh|bash)\s+-i\b.*[<>]|python[0-9.]*\s+-c\s+.*socket|perl\s+-e\s+.*socket/i;
const NETWORK_TOOL = /^(curl|wget|nc|ncat|netcat|socat|tftp|ftp)$/;
const SERVER = /^(node|next-server|php-fpm.*|php|java|ruby|puma|gunicorn|uwsgi|uvicorn|nginx|apache2|httpd|bun|deno|dotnet)$/;

/**
 * Addresses seen in attacks on servers Vigil watches. Extend with SECURITY_BAD_ADDRESSES.
 * Dec 2026: the XMRig relays and the address the site's exploit payload came from.
 */
export const KNOWN_BAD_ADDRESSES = ['45.196.97.119', '91.208.184.203', '156.246.94.183', '216.9.226.120'];

export function badAddresses(): string[] {
  const extra = (process.env.SECURITY_BAD_ADDRESSES ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return [...KNOWN_BAD_ADDRESSES, ...extra];
}

/**
 * @param exes host /proc/<pid>/exe targets, when Vigil can see the host's processes (pid: host).
 */
export function classifyProcesses(procs: Proc[], exes: Map<number, string | null> = new Map(), bad = badAddresses()): Finding[] {
  const out: Finding[] = [];
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const describe = (p: Proc) => `pid ${p.pid}, user ${p.user}, ${p.cpu}% CPU, ${Math.round(p.rssKb / 1024)} MB, running ${Math.round(p.etimes / 3600)}h: ${p.args.slice(0, 160)}`;

  for (const p of procs) {
    // Kernel threads live outside every container. One "inside" is a program that renamed
    // itself to look like one — what miners do to hide in `ps`.
    if (/^\[[^\]]+\]$/.test(p.args.trim()) || /^\[[^\]]+\]$/.test(p.comm)) {
      out.push({ code: 'fake-kernel-thread', severity: 'high', pid: p.pid, title: `A process disguised as the kernel thread ${p.args.trim()}`, detail: describe(p) });
      continue;
    }

    const exe = exes.get(p.pid);
    if (exe && (exe.includes('memfd:') || exe.endsWith(' (deleted)'))) {
      out.push({ code: 'fileless-process', severity: 'high', pid: p.pid, title: 'A program running from memory, with no file on disk', detail: `${describe(p)} (exe → ${exe})` });
      continue;
    }

    if (MINER.test(p.args) || MINER.test(p.comm)) {
      out.push({ code: 'miner-process', severity: 'high', pid: p.pid, title: 'A cryptocurrency miner', detail: describe(p) });
      continue;
    }

    if (REVERSE_SHELL.test(p.args)) {
      out.push({ code: 'reverse-shell', severity: 'high', pid: p.pid, title: 'A reverse shell (remote control of this container)', detail: describe(p) });
      continue;
    }

    const address = bad.find((a) => p.args.includes(a));
    if (address) {
      out.push({ code: 'known-bad-address', severity: 'high', pid: p.pid, title: `A process using ${address}, an address known from attacks`, detail: describe(p) });
      continue;
    }

    // A web server downloading something is how most payloads arrive. A plain shell child is
    // too common (start scripts, child_process.exec) to report.
    const parent = byPid.get(p.ppid);
    if (parent && NETWORK_TOOL.test(p.comm) && SERVER.test(parent.comm)) {
      out.push({ code: 'network-tool-from-server', severity: 'medium', pid: p.pid, title: `${parent.comm} started ${p.comm}`, detail: `${describe(p)} — started by ${parent.comm} (pid ${parent.pid})` });
    }
  }
  return out;
}

const PERSISTENCE = [
  /^\/etc\/crontabs(\/|$)/, /^\/etc\/cron\.(d|hourly|daily|weekly|monthly)\//, /^\/etc\/crontab$/, /^\/var\/spool\/cron\//,
  /^\/etc\/ld\.so\.preload$/, /^\/root\/\.ssh\//, /^\/home\/[^/]+\/\.ssh\//, /^\/etc\/sudoers/,
  /^\/etc\/init\.d\//, /^\/etc\/systemd\//, /^\/etc\/rc\.local$/, /^\/etc\/profile\.d\//, /^\/root\/\.(bashrc|profile)$/,
];

/** Files at / that containers legitimately create. */
const ROOT_OK = /^\/(\.dockerenv|\.docker|healthcheck|ready|tmp|run|var|home|proc|sys|dev)$/;

export interface DiffEntry { kind: 'A' | 'C' | 'D'; path: string }

export function parseDiff(output: string): DiffEntry[] {
  return output.split('\n').map((l) => /^([ACD]) (.+)$/.exec(l.trim())).filter((m): m is RegExpExecArray => Boolean(m))
    .map((m) => ({ kind: m[1] as DiffEntry['kind'], path: m[2] }));
}

/**
 * `docker diff` lists every parent directory of a changed file as changed too. Only the leaves
 * say what happened.
 */
function leaves(entries: DiffEntry[]): DiffEntry[] {
  const paths = entries.map((e) => e.path);
  return entries.filter((e) => !paths.some((p) => p !== e.path && p.startsWith(`${e.path}/`)));
}

export function classifyDiff(entries: DiffEntry[], ignore: string[] = []): Finding[] {
  const out: Finding[] = [];
  const relevant = leaves(entries).filter((e) => !ignore.some((i) => e.path === i || e.path.startsWith(`${i.replace(/\/$/, '')}/`)));

  const persistence = relevant.filter((e) => PERSISTENCE.some((r) => r.test(e.path)));
  if (persistence.length) {
    out.push({
      code: 'persistence-file', severity: 'high',
      title: 'Files that make a program start again by itself were changed',
      detail: persistence.map((e) => `${e.kind === 'A' ? 'added' : e.kind === 'D' ? 'deleted' : 'changed'} ${e.path}`).join(', '),
      paths: persistence.filter((e) => e.kind !== 'D').map((e) => e.path),
    });
  }

  const rootFiles = relevant.filter((e) => e.kind === 'A' && /^\/[^/]+$/.test(e.path) && !ROOT_OK.test(e.path));
  if (rootFiles.length) {
    out.push({
      code: 'new-root-file', severity: 'medium',
      title: `New file${rootFiles.length > 1 ? 's' : ''} at the top of the filesystem`,
      detail: rootFiles.map((e) => e.path).join(', '),
      paths: rootFiles.map((e) => e.path),
    });
  }
  return out;
}

/** Added files in places where programs are dropped, to check for the executable bit. */
export function dropCandidates(entries: DiffEntry[]): string[] {
  return leaves(entries).filter((e) => e.kind === 'A' && /^\/(tmp|var\/tmp|dev\/shm)\/[^/]+(\/[^/]+)?$/.test(e.path)).map((e) => e.path).slice(0, 50);
}

/** Overall severity: a medium signal next to another becomes high. */
export function overall(findings: Finding[]): Severity | null {
  if (findings.length === 0) return null;
  if (findings.some((f) => f.severity === 'high')) return 'high';
  return new Set(findings.map((f) => f.code)).size >= 2 ? 'high' : 'medium';
}

/** Detections certain enough to act on without a person, when the operator opted in. */
export function quarantineWorthy(findings: Finding[]): boolean {
  return findings.some((f) => f.code === 'fake-kernel-thread' || f.code === 'fileless-process' || f.code === 'miner-process');
}
