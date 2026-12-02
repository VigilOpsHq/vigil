import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-report-'));
process.env.BACKUP_DIR = dir;

import {
  dueMonth, formatReport, loadMonth, monthOf, previousMonth, recordAudit, recordBackup,
  recordSnapshot, resetReportState, uptimePercent,
} from '../src/report';
import { SystemSnapshot } from '../src/types';

const POLL = 60_000;

function snap(over: { site?: boolean; nginx?: boolean; app?: string; job?: boolean } = {}): SystemSnapshot {
  return {
    timestamp: new Date(),
    containers: [
      { id: 'a', name: 'app', state: over.app ?? 'running', status: '', runningFor: '' },
      // A finished one-off job must never count as an outage.
      ...(over.job ? [{ id: 'j', name: 'migrate', state: 'exited', status: '', runningFor: '', restartPolicy: 'no', exitCode: 0 }] : []),
    ],
    disk: { usedPercent: 40, used: '', available: '', total: '' },
    memory: { usedPercent: 30, usedMb: 0, totalMb: 0, freeMb: 0 },
    nginx: { running: over.nginx ?? true },
    healthChecks: [{ url: 'https://api.example.com/health', statusCode: over.site === false ? 502 : 200, healthy: over.site ?? true, responseTimeMs: 5 }],
  };
}

beforeEach(() => {
  fs.rmSync(path.join(dir, 'reports'), { recursive: true, force: true });
  resetReportState();
});

test('downtime, outages and longest outage come from the poll samples', () => {
  const t0 = new Date(2026, 10, 10, 12, 0).getTime();
  const at = (min: number) => new Date(t0 + min * 60_000);
  recordSnapshot(snap(), POLL, at(0));
  recordSnapshot(snap({ site: false }), POLL, at(1));
  recordSnapshot(snap({ site: false }), POLL, at(2));
  recordSnapshot(snap({ site: false }), POLL, at(3));
  recordSnapshot(snap(), POLL, at(4));
  recordSnapshot(snap({ site: false, job: true }), POLL, at(5));
  recordSnapshot(snap({ job: true }), POLL, at(6));

  const s = loadMonth('2026-11')!;
  const site = s.targets['https://api.example.com/health'];
  assert.equal(site.outages, 2);
  assert.equal(site.downMs, 4 * 60_000);
  assert.equal(site.longestMs, 2 * 60_000);
  assert.equal(site.downSince, undefined);
  assert.equal(s.watchedMs, 6 * 60_000);
  assert.equal(s.targets.app.outages, 0);
  assert.equal(s.targets.migrate, undefined);
  assert.ok(Math.abs(uptimePercent(site) - 33.33) < 0.1);
});

test('a gap while Vigil was stopped is not counted as up or down', () => {
  const t0 = new Date(2026, 10, 10, 12, 0).getTime();
  recordSnapshot(snap({ site: false }), POLL, new Date(t0));
  recordSnapshot(snap({ site: false }), POLL, new Date(t0 + 6 * 3_600_000));
  const site = loadMonth('2026-11')!.targets['https://api.example.com/health'];
  assert.equal(site.downMs, 0);
  assert.equal(site.outages, 1);
});

test('an outage that spans the 1st shows in both months', () => {
  recordSnapshot(snap({ app: 'restarting' }), POLL, new Date(2026, 10, 30, 23, 59));
  recordSnapshot(snap({ app: 'restarting' }), POLL, new Date(2026, 11, 1, 0, 0));
  recordSnapshot(snap(), POLL, new Date(2026, 11, 1, 0, 1));
  assert.ok(loadMonth('2026-11')!.targets.app.downSince, 'November ends with app still down');
  const dec = loadMonth('2026-12')!.targets.app;
  assert.equal(dec.outages, 1);
  assert.equal(dec.downSince, undefined);
});

test('backups, fixes, approvals, alerts, diagnoses and deploys are counted', () => {
  const now = new Date(2026, 10, 5, 2, 0);
  recordBackup('wami-mysql', true, { bytes: 5_000_000 }, now);
  recordBackup('wami-mysql', false, { error: 'mysqldump: access denied' }, now);
  const ts = now.toISOString();
  recordAudit({ timestamp: ts, trigger: 'rule', ruleId: 'container-down', action: 'docker restart app', result: 'success', message: '' });
  recordAudit({ timestamp: ts, trigger: 'ai', action: 'docker system prune -f', result: 'failed', message: '' });
  recordAudit({ timestamp: ts, trigger: 'ai', action: 'docker restart app', result: 'pending_approval', message: '' });
  recordAudit({ timestamp: ts, trigger: 'approval', action: 'docker restart app', result: 'success', message: '' });
  recordAudit({ timestamp: ts, trigger: 'rule', ruleId: 'nginx-down', result: 'alert', message: 'Port 80' });
  recordAudit({ timestamp: ts, trigger: 'rule', ruleId: 'diagnose', result: 'alert', message: 'zikor-laravel: Laravel config cache' });
  recordAudit({ timestamp: ts, trigger: 'manual', action: 'deploy shop', result: 'success', message: '' });

  const s = loadMonth('2026-11')!;
  assert.deepEqual([s.backups.ok, s.backups.failed, s.backups.bytes], [1, 1, 5_000_000]);
  assert.equal(s.backups.failures[0].error, 'mysqldump: access denied');
  assert.deepEqual([s.fixes.ok, s.fixes.failed], [2, 1]);
  assert.equal(s.fixes.byCommand['docker restart app'], 2);
  assert.deepEqual([s.approvals.asked, s.approvals.approved], [1, 1]);
  assert.equal(s.alerts, 1);
  assert.deepEqual(s.diagnoses, { 'zikor-laravel': 1 });
  assert.deepEqual(s.deploys, { ok: 1, failed: 0, byApp: { shop: 1 } });

  const text = formatReport(s);
  assert.match(text, /November 2026/);
  assert.match(text, /1 done, 1 failed/);
  assert.match(text, /mysqldump: access denied/);
  assert.match(text, /`docker restart app` ×2/);
  assert.match(text, /zikor-laravel ×1/);
});

test('a month without backups says so', () => {
  recordSnapshot(snap(), POLL, new Date(2026, 10, 3));
  assert.match(formatReport(loadMonth('2026-11')!), /No backups ran/);
});

test('the report is due once, for the previous month, only when it has data', () => {
  const dec2 = new Date(2026, 11, 2);
  assert.equal(dueMonth(dec2, null, () => true), '2026-11');
  assert.equal(dueMonth(dec2, '2026-11', () => true), null);
  assert.equal(dueMonth(dec2, '2026-10', () => false), null);
  assert.equal(dueMonth(new Date(2027, 0, 1), '2026-11', () => true), '2026-12');
  assert.equal(previousMonth('2027-01'), '2026-12');
  assert.equal(monthOf(new Date(2026, 0, 31)), '2026-01');
});
