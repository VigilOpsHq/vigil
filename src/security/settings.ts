/**
 * Whether Vigil may quarantine a container on its own (for unmistakable signs only).
 *
 * Set from three places: `vigil security auto-quarantine on|off` on the server, the VigilOps
 * Cloud dashboard (arrives with the heartbeat), or SECURITY_AUTO_QUARANTINE in .env as the
 * default. The most recent change wins, so the server and the dashboard never fight: each
 * change carries the time it was made, and the heartbeat sends the newer one both ways.
 *
 * Kept in a file, not the environment, so a change takes effect at the next scan without a
 * restart, and the CLI (another process) can make it.
 */
import fs from 'fs';
import path from 'path';
import { error } from '../logger';

export type SettingSource = 'server' | 'dashboard';

export interface AutoQuarantineSetting {
  enabled: boolean;
  /** When it was last changed, ISO; null when nobody changed it (the .env default applies). */
  changedAt: string | null;
  source: SettingSource | 'default';
}

const file = () => path.join(process.env.BACKUP_DIR ?? '/var/backups/vigil', 'security', 'settings.json');

function envDefault(): boolean {
  return /^(1|true|on|yes)$/i.test(process.env.SECURITY_AUTO_QUARANTINE ?? '');
}

export function autoQuarantine(): AutoQuarantineSetting {
  try {
    const s = JSON.parse(fs.readFileSync(file(), 'utf8')) as { autoQuarantine?: { enabled?: unknown; changedAt?: unknown; source?: unknown } };
    const a = s.autoQuarantine;
    if (a && typeof a.enabled === 'boolean' && typeof a.changedAt === 'string') {
      return { enabled: a.enabled, changedAt: a.changedAt, source: a.source === 'dashboard' ? 'dashboard' : 'server' };
    }
  } catch { /* not set yet */ }
  return { enabled: envDefault(), changedAt: null, source: 'default' };
}

export function setAutoQuarantine(enabled: boolean, source: SettingSource, changedAt = new Date().toISOString()): AutoQuarantineSetting {
  const setting = { enabled, changedAt, source };
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file(), JSON.stringify({ autoQuarantine: setting }, null, 2), { mode: 0o600 });
  } catch (err) {
    error('[security] Could not save the auto-quarantine setting', err);
    throw err;
  }
  return setting;
}

/**
 * Apply what the dashboard sent with the heartbeat, if it is newer than what is here.
 * Returns true when the setting changed.
 */
export function applyFromDashboard(remote: { enabled?: unknown; changedAt?: unknown } | null | undefined): boolean {
  if (!remote || typeof remote.enabled !== 'boolean' || typeof remote.changedAt !== 'string' || Number.isNaN(Date.parse(remote.changedAt))) return false;
  const local = autoQuarantine();
  if (local.changedAt && Date.parse(local.changedAt) >= Date.parse(remote.changedAt)) return false;
  if (local.enabled === remote.enabled && local.changedAt === remote.changedAt) return false;
  setAutoQuarantine(remote.enabled, 'dashboard', remote.changedAt);
  return true;
}
