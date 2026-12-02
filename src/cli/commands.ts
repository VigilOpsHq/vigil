
import { collect, getContainers, getContainerLogs, getDisk, getMemory, getNginx, getHealthChecks } from '../collector';
import { execute, isSafeCommand } from '../executor';
import { deploy, listApps } from '../deploy/deployer';
import { addApp, allApps, removeApp } from '../deploy/apps';
import { info, error } from '../logger';
import readline from 'readline';
import { BACKUP_DIR, backupAndNotify, detectDatabase, formatSize, listBackups, restore, restoreTarget } from '../backup/engine';
import { describeSchedule, loadSchedules, removeSchedule, setSchedule } from '../backup/schedule';
import { restoreTest } from '../backup/restore-test';
import { describe, lastReversible, undo } from '../undo';
import { currentVersion, isNewer, latestRelease, rememberLatest } from '../update';
import * as cloud from '../cloud';

const syncSchedules = () => (cloud.cloudEnabled() ? cloud.heartbeat().then(() => undefined).catch(() => undefined) : Promise.resolve());

export interface CLICommand {
  name: string;
  description: string;
  usage: string;
  handler: (args: string[]) => Promise<void>;
}

export const statusCommand: CLICommand = {
  name: 'status',
  description: 'Full system snapshot (containers, disk, memory, nginx, health)',
  usage: 'vigil status',
  handler: async () => {
    const snapshot = await collect();

    console.log('\n📊 VIGIL STATUS\n');

    console.log('🐳 CONTAINERS');
    if (snapshot.containers.length === 0) {
      console.log('   (none)');
    } else {
      snapshot.containers.forEach((c) => {
        const icon = c.state === 'running' ? '🟢' : '🔴';
        console.log(`   ${icon} ${c.name.padEnd(30)} [${c.state}] ${c.status}`);
      });
    }

    console.log('\n💾 DISK');
    const diskIcon = snapshot.disk.usedPercent >= 85 ? '⚠️ ' : '✅';
    console.log(`   ${diskIcon}${snapshot.disk.usedPercent}% used (${snapshot.disk.used} / ${snapshot.disk.total})`);
    console.log(`      Free: ${snapshot.disk.available}`);

    console.log('\n🧠 MEMORY');
    const memIcon = snapshot.memory.usedPercent >= 90 ? '⚠️ ' : '✅';
    console.log(`   ${memIcon}${snapshot.memory.usedPercent}% used (${snapshot.memory.usedMb}MB / ${snapshot.memory.totalMb}MB)`);
    console.log(`      Free: ${snapshot.memory.freeMb}MB`);

    console.log('\n🌐 NGINX');
    const nginxIcon = snapshot.nginx.running ? '🟢' : '🔴';
    console.log(`   ${nginxIcon} ${snapshot.nginx.running ? 'Running' : 'NOT RUNNING'}`);

    if (snapshot.healthChecks.length > 0) {
      console.log('\n❤️ HEALTH CHECKS');
      snapshot.healthChecks.forEach((h) => {
        const icon = h.healthy ? '🟢' : '🔴';
        console.log(`   ${icon} ${h.url}`);
        console.log(`      Status: ${h.statusCode ?? 'no response'} | Response: ${h.responseTimeMs}ms`);
      });
    }

    console.log('\n');
  },
};

export const containersCommand: CLICommand = {
  name: 'containers',
  description: 'List all Docker containers',
  usage: 'vigil containers',
  handler: async () => {
    const containers = await getContainers();

    console.log('\n🐳 CONTAINERS\n');
    if (containers.length === 0) {
      console.log('   (none)');
    } else {
      containers.forEach((c) => {
        const icon = c.state === 'running' ? '🟢' : '🔴';
        console.log(`   ${icon} ${c.name.padEnd(30)} [${c.state}]`);
        console.log(`      ID: ${c.id}`);
        console.log(`      Status: ${c.status}`);
        console.log(`      Running for: ${c.runningFor}\n`);
      });
    }
  },
};

export const logsCommand: CLICommand = {
  name: 'logs',
  description: 'Get logs from a container',
  usage: 'vigil logs <container-name> [lines]',
  handler: async (args) => {
    if (args.length === 0) {
      console.error('❌ Usage: vigil logs <container-name> [lines]');
      process.exit(1);
    }

    const containerName = args[0];
    const lines = parseInt(args[1] ?? '50', 10);

    console.log(`\n📋 Logs from ${containerName} (last ${lines} lines)\n`);

    const result = await getContainerLogs(containerName, lines);
    console.log(result.logs || '(no logs)');
    console.log('');
  },
};

export const restartCommand: CLICommand = {
  name: 'restart',
  description: 'Restart a Docker container',
  usage: 'vigil restart <container-name>',
  handler: async (args) => {
    if (args.length === 0) {
      console.error('❌ Usage: vigil restart <container-name>');
      process.exit(1);
    }

    const containerName = args[0];
    const command = `docker restart ${containerName}`;

    if (!isSafeCommand(command)) {
      console.error(`❌ Unsafe command blocked: ${command}`);
      process.exit(1);
    }

    console.log(`\n🔄 Restarting ${containerName}...`);
    const result = await execute(command);

    if (result.success) {
      console.log(`✅ ${containerName} restarted successfully\n`);
    } else {
      console.error(`❌ Failed to restart ${containerName}: ${result.error}\n`);
      process.exit(1);
    }
  },
};

export const diskCommand: CLICommand = {
  name: 'disk',
  description: 'Show disk usage',
  usage: 'vigil disk',
  handler: async () => {
    const disk = await getDisk();

    console.log('\n💾 DISK USAGE\n');
    console.log(`   Total: ${disk.total}`);
    console.log(`   Used:  ${disk.used} (${disk.usedPercent}%)`);
    console.log(`   Free:  ${disk.available}\n`);

    if (disk.usedPercent >= 85) {
      console.log('   ⚠️  WARNING: Disk usage is high!\n');
    }
  },
};

export const memoryCommand: CLICommand = {
  name: 'memory',
  description: 'Show memory usage',
  usage: 'vigil memory',
  handler: async () => {
    const memory = await getMemory();

    console.log('\n🧠 MEMORY USAGE\n');
    console.log(`   Total: ${memory.totalMb}MB`);
    console.log(`   Used:  ${memory.usedMb}MB (${memory.usedPercent}%)`);
    console.log(`   Free:  ${memory.freeMb}MB\n`);

    if (memory.usedPercent >= 90) {
      console.log('   ⚠️  WARNING: Memory usage is high!\n');
    }
  },
};

export const healthCommand: CLICommand = {
  name: 'health',
  description: 'Run health checks on configured endpoints',
  usage: 'vigil health',
  handler: async () => {
    const checks = await getHealthChecks();

    console.log('\n❤️ HEALTH CHECKS\n');

    if (checks.length === 0) {
      console.log('   (no health checks configured)');
    } else {
      checks.forEach((check) => {
        const icon = check.healthy ? '🟢' : '🔴';
        console.log(`   ${icon} ${check.url}`);
        console.log(`      Status: ${check.statusCode ?? 'no response'}`);
        console.log(`      Response time: ${check.responseTimeMs}ms\n`);
      });
    }
  },
};

export const appsCommand: CLICommand = {
  name: 'apps',
  description: 'List apps registered for deployment',
  usage: 'vigil apps',
  handler: async () => {
    const apps = listApps();

    console.log('\n📦 DEPLOYABLE APPS\n');
    if (apps.length === 0) {
      console.log('   (no apps registered)');
    } else {
      apps.forEach((app) => {
        console.log(`   • ${app}`);
      });
    }
    console.log('');
  },
};

export const deployCommand: CLICommand = {
  name: 'deploy',
  description: 'Deploy an app',
  usage: 'vigil deploy <app-name>',
  handler: async (args) => {
    if (args.length === 0) {
      console.error('❌ Usage: vigil deploy <app-name>');
      console.error('   Run: vigil apps  (to see available apps)');
      process.exit(1);
    }

    const appName = args[0];
    const apps = listApps();

    if (!apps.includes(appName)) {
      console.error(`❌ Unknown app: ${appName}`);
      console.error(
        apps.length
          ? `   Available: ${apps.join(', ')}`
          : `   No apps are registered yet. Register this one with:
   vigil app add ${appName} --compose /opt/${appName}/docker-compose.yml --service app --image ghcr.io/you/${appName}`
      );
      process.exit(1);
    }

    console.log(`\n🚀 Deploying ${appName}...\n`);
    const result = await deploy(appName);

    if (result.success) {
      console.log(`✅ Deploy succeeded: ${appName} (healthy in ${result.duration}s)\n`);
    } else {
      console.error(`❌ Deploy failed: ${appName}\n${result.message}\n`);
      process.exit(1);
    }
  },
};

export const backupCommand: CLICommand = {
  name: 'backup',
  description: 'Back up a database container, or manage backup schedules',
  usage: 'vigil backup <container> [database]',
  handler: async (args) => {
    const [first, ...rest] = args;

    if (first === 'schedules') {
      const schedules = loadSchedules();
      console.log('\n🗓  BACKUP SCHEDULES\n');
      if (schedules.length === 0) console.log('   (none) — add one: vigil backup schedule <container> daily 02:00');
      schedules.forEach((s) => console.log(`   • ${s.container.padEnd(30)} ${describeSchedule(s)}`));
      console.log('');
      return;
    }

    if (first === 'schedule') {
      const [container, ...spec] = rest;
      if (!container || spec.length === 0) {
        console.error('❌ Usage: vigil backup schedule <container> hourly | daily [HH:MM] | weekly [day] [HH:MM]');
        process.exit(1);
      }
      await detectDatabase(container);
      const s = setSchedule(container, spec);
      console.log(`\n🗓  ${container} will be backed up ${describeSchedule(s)} (server time)\n`);
      await syncSchedules();
      return;
    }

    if (first === 'unschedule') {
      if (!rest[0]) {
        console.error('❌ Usage: vigil backup unschedule <container>');
        process.exit(1);
      }
      console.log(removeSchedule(rest[0]) ? `\n🗓  Schedule removed for ${rest[0]}\n` : `\n${rest[0]} had no schedule\n`);
      await syncSchedules();
      return;
    }

    if (!first) {
      console.error('❌ Usage: vigil backup <container> [database]');
      console.error('   Example: vigil backup songdis-postgres');
      process.exit(1);
    }

    console.log(`\n⏳ Backing up ${first}...`);
    const r = await backupAndNotify(first, rest[0]);
    console.log(`✅ Saved ${r.path} (${formatSize(r.sizeBytes)}, ${Math.round(r.durationMs / 1000)}s)`);
    console.log(`   Copies: server disk${r.offsite.length ? ', ' + r.offsite.join(', ') : ' only'}\n`);
  },
};

export const backupsCommand: CLICommand = {
  name: 'backups',
  description: 'List backups stored on this server',
  usage: 'vigil backups [container]',
  handler: async (args) => {
    const files = listBackups(args[0]);
    console.log(`\n🗄  BACKUPS in ${BACKUP_DIR}\n`);
    if (files.length === 0) console.log('   (none)');
    files.forEach((b) => console.log(`   ${b.file}\n      ${formatSize(b.sizeBytes)} — ${b.createdAt.toLocaleString()}`));
    console.log('');
  },
};

export const restoreCommand: CLICommand = {
  name: 'restore',
  description: 'Restore a database from a backup file',
  usage: 'vigil restore <file> [container] [database] [--yes]  |  vigil restore test <file|container> [--keep]',
  handler: async (args) => {
    if (args[0] === 'test') {
      const keep = args.includes('--keep');
      const which = args.slice(1).find((a) => !a.startsWith('--'));
      if (!which) {
        console.error('❌ Usage: vigil restore test <file|container> [--keep]');
        console.error('   Example: vigil restore test api-postgres');
        process.exit(1);
      }

      console.log(`\n🧪 Testing a restore of ${which}`);
      console.log('   Nothing touches your live database: the backup is loaded into a');
      console.log('   throwaway container with no network, which is removed afterwards.\n');

      const result = await restoreTest(which, { keep });

      console.log(`   File:     ${result.file} (${formatSize(result.sizeBytes)})`);
      console.log(`   Restored: ${result.image} in ${result.durationSeconds}s`);
      console.log(`   Tables:   ${result.tablesRestored}${result.tablesLive !== null ? ` (live has ${result.tablesLive})` : ''}`);
      if (result.counts.length) {
        console.log('\n   Rows in the largest tables:');
        const nameWidth = Math.max(...result.counts.map((c) => c.table.length));
        const numWidth = Math.max(...result.counts.map((c) => c.restored.toLocaleString().length));
        for (const c of result.counts) {
          const rows = c.restored.toLocaleString().padStart(numWidth);
          const live = c.live === null
            ? ''
            : c.live === c.restored
              ? '  = live'
              : `  live ${c.live.toLocaleString()}`;
          console.log(`      ${c.table.padEnd(nameWidth)}  ${rows}${live}`);
        }
      }
      if (result.warnings.length) {
        console.log('');
        for (const w of result.warnings) console.log(`   ⚠️  ${w}`);
      }
      console.log(result.ok
        ? '\n✅ This backup restores.\n'
        : '\n❌ This backup did not restore cleanly. Do not rely on it.\n');
      if (!result.ok) process.exit(1);
      return;
    }

    const yes = args.includes('--yes');
    const [file, container, database] = args.filter((a) => a !== '--yes');
    if (!file) {
      console.error('❌ Usage: vigil restore <file> [container] [database] [--yes]');
      console.error('   Or test one safely: vigil restore test <file|container>');
      console.error('   See files: vigil backups');
      process.exit(1);
    }

    const target = await restoreTarget(file, container, database);

    if (!yes) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const answer = await new Promise<string>((resolve) =>
        rl.question(`⚠️  This will OVERWRITE database "${target.database}" in ${target.container}. Type "yes" to continue: `, resolve)
      );
      rl.close();
      if (answer.trim().toLowerCase() !== 'yes') {
        console.log('Cancelled.');
        return;
      }
    }

    console.log(`\n⏳ Taking a safety backup of ${target.database}, then restoring ${file} into ${target.container}...`);
    const { safetyBackup } = await restore(file, container, database);
    console.log(`✅ Restore complete. Previous data saved as ${safetyBackup}\n`);
  },
};

const flag = (args: string[], name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

export const appCommand: CLICommand = {
  name: 'app',
  description: 'Register apps that VigilOps can deploy',
  usage: 'vigil app add <name> --compose <file> --service <name> --image <image> [--health <url>] [--timeout 60] [--no-rollback]',
  handler: async (args) => {
    const [sub, name] = args;

    if (sub === 'list' || !sub) {
      const apps = allApps();
      console.log('\n📦 REGISTERED APPS\n');
      if (Object.keys(apps).length === 0) {
        console.log('   (none) — add one: vigil app add myapp --compose /opt/myapp/docker-compose.yml --service app --image ghcr.io/me/myapp');
      }
      for (const [appName, c] of Object.entries(apps)) {
        console.log(`   • ${appName}`);
        console.log(`      compose: ${c.composePath} (service ${c.service})`);
        console.log(`      image:   ${c.image}`);
        console.log(`      health:  ${c.healthCheckUrl || '(none)'}${c.healthCheckUrl ? ` — ${c.healthCheckTimeout}s, rollback ${c.rollbackOnFailure ? 'on' : 'off'}` : ''}`);
      }
      console.log('');
      return;
    }

    if (sub === 'add') {
      if (!name) {
        console.error('❌ Usage: vigil app add <name> --compose <file> --service <name> --image <image> [--health <url>]');
        process.exit(1);
      }
      const app = addApp({
        name,
        composePath: flag(args, 'compose') ?? '',
        service: flag(args, 'service') ?? '',
        image: flag(args, 'image') ?? '',
        healthCheckUrl: flag(args, 'health'),
        healthCheckTimeout: flag(args, 'timeout') ? parseInt(flag(args, 'timeout')!, 10) : undefined,
        rollbackOnFailure: !args.includes('--no-rollback'),
      });
      console.log(`\n✅ Registered "${name}"`);
      console.log(`   Deploy it with: vigil deploy ${name}`);
      console.log(app.healthCheckUrl ? `   After deploying, ${app.healthCheckUrl} must answer within ${app.healthCheckTimeout}s or it rolls back.\n` : '   No health check set, so a successful restart counts as done.\n');
      return;
    }

    if (sub === 'remove') {
      if (!name) {
        console.error('❌ Usage: vigil app remove <name>');
        process.exit(1);
      }
      console.log(removeApp(name) ? `\n🗑  Removed "${name}"\n` : `\n"${name}" was not registered (apps defined in code can't be removed here)\n`);
      return;
    }

    console.error('❌ Usage: vigil app add <name> --compose <file> --service <name> --image <image> [--health <url>] | list | remove <name>');
    process.exit(1);
  },
};

export const cloudCommand: CLICommand = {
  name: 'cloud',
  description: 'Connect this server to VigilOps Cloud',
  usage: 'vigil cloud connect <token> | status | backups [container] | delete <file>... | prune | disconnect',
  handler: async (args) => {
    const [sub, arg] = args;
    const gb = (n: number) => formatSize(n);

    if (sub === 'connect') {
      if (!arg) {
        console.error('❌ Usage: vigil cloud connect <token>');
        console.error('   Get a token at https://vigilops.cloud/app → Add server');
        process.exit(1);
      }
      const status = await cloud.connect(arg);
      console.log(`\n☁️  Connected to VigilOps Cloud as "${status.server.name}"`);
      if (status.limits) {
        console.log(`   Plan: ${status.plan} · ${gb(status.limits.storageBytes)} storage · backups kept ${status.limits.retentionDays} days`);
        console.log('   Every backup from now on is also stored in VigilOps Cloud.\n');
      } else {
        console.log('   ⚠️  This account has no active Pro or Team plan, so backups will not be stored in the cloud.\n');
      }
      return;
    }

    if (sub === 'status') {
      if (!cloud.cloudEnabled()) {
        console.log('\nNot connected. Get a token at https://vigilops.cloud/app, then run: vigil cloud connect <token>\n');
        return;
      }
      const status = await cloud.heartbeat();
      console.log(`\n☁️  Connected as "${status.server.name}"`);
      console.log(status.limits ? `   Plan: ${status.plan} · ${gb(status.limits.storageBytes)} storage · ${status.limits.retentionDays}-day retention\n` : '   No active plan\n');
      return;
    }

    if (sub === 'backups') {
      const list = await cloud.listCloudBackups(arg);
      console.log('\n☁️  BACKUPS IN VIGILOPS CLOUD\n');
      if (list.length === 0) console.log('   (none)');
      list.forEach((b) => console.log(`   ${b.file}\n      ${gb(b.size_bytes)} — ${new Date(b.completed_at).toLocaleString()}`));
      console.log('\n   Restore any of them with: vigil restore <file>\n');
      return;
    }

    if (sub === 'delete') {
      const files = args.slice(1);
      if (files.length === 0) {
        console.error('❌ Usage: vigil cloud delete <file> [file...]   (see: vigil cloud backups)');
        process.exit(1);
      }
      let freed = 0;
      for (const file of files) {
        try {
          const r = await cloud.deleteCloudBackup(file);
          freed += r.bytes;
          console.log(`   🗑  ${file}`);
        } catch (err) {
          console.log(`   ❌ ${file} — ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      console.log(`\nFreed ${gb(freed)} in VigilOps Cloud.\n`);
      return;
    }

    if (sub === 'prune') {
      const r = await cloud.thinCloudBackups();
      console.log(r.removed
        ? `\n☁️  Kept every backup from the last 3 days and one a day before that.\n   Removed ${r.removed} older backup(s), freed ${gb(r.bytes)}.\n`
        : '\n☁️  Nothing to prune — older backups are already one a day.\n');
      return;
    }

    if (sub === 'disconnect') {
      console.log(cloud.disconnect() ? '\nDisconnected from VigilOps Cloud. Backups already stored there are kept.\n' : '\nThis server was not connected (or uses VIGIL_CLOUD_TOKEN in .env).\n');
      return;
    }

    console.error('❌ Usage: vigil cloud connect <token> | status | backups [container] | delete <file>... | prune | disconnect');
    process.exit(1);
  },
};

export const undoCommand: CLICommand = {
  name: 'undo',
  description: 'Reverse the last deploy or restore',
  usage: 'vigil undo [--yes]',
  handler: async (args) => {
    const entry = lastReversible();
    if (!entry) {
        console.log('\nNothing to undo. VigilOps can reverse the last deploy or the last restore.\n');
      return;
    }

    console.log(`\n↩️  Last reversible action: ${describe(entry)}\n`);

    if (!args.includes('--yes')) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const answer = await new Promise<string>((resolve) =>
        rl.question('Undo it? Type "yes" to continue: ', resolve)
      );
      rl.close();
      if (answer.trim().toLowerCase() !== 'yes') {
        console.log('Cancelled.\n');
        return;
      }
    }

    const result = await undo(entry);
    console.log(`\n✅ ${result.what} — ${result.detail}\n`);
  },
};

export const versionCommand: CLICommand = {
  name: 'version',
  description: 'Show the running version and check for updates',
  usage: 'vigil version',
  handler: async () => {
    const current = currentVersion();
    console.log(`\nVigilOps ${current}`);
    try {
      const latest = await latestRelease();
      rememberLatest(latest);
      console.log(
        isNewer(latest.version, current)
          ? `⬆️  ${latest.version} is available — run: vigil update\n   ${latest.url}\n`
          : '✅ Up to date\n'
      );
    } catch (err) {
      console.log(`(couldn't check for updates: ${err instanceof Error ? err.message : String(err)})\n`);
    }
  },
};

export const helpCommand: CLICommand = {
  name: 'help',
  description: 'Show help',
  usage: 'vigil help',
  handler: async () => {
    console.log(`
🤖 VIGIL - Server Assistant

USAGE:
  vigil <command> [options]

COMMANDS:
  status              Full system snapshot
  containers          List all containers
  logs <name>         Get logs from container
  restart <name>      Restart a container
  diagnose <name>     Find out why a container is failing (--prompt: for your coding agent)
  incidents [id]      Incidents Vigil investigated
  disk                Show disk usage
  memory              Show memory usage
  health              Run health checks
  report [last|YYYY-MM]  Monthly report: downtime, backups, fixes, alerts
  security            Look inside every container for signs of a break-in
  security auto-quarantine on|off   Let Vigil stop a broken-into container on its own
  apps                List deployable apps
  app add <name> …    Register an app for deploys
  deploy <app>        Deploy an app
  version             Show version and check for updates

CLOUD (Pro and Team):
  cloud connect <token>                   Connect this server to VigilOps Cloud
  cloud status                            Show connection and plan
  cloud backups [container]               List backups stored in the cloud
  cloud delete <file>...                  Delete backups from the cloud
  cloud prune                             Free cloud space: keep 3 days of backups, then one a day
  cloud disconnect                        Stop sending backups to the cloud
  help                Show this help

SERVICE:
  start               Start the Vigil service
  stop                Stop the Vigil service
  update              Update Vigil to the newest version

BACKUPS:
  backup <container> [db]                 Back up a database now
  backups [container]                     List backups on this server
  restore <file> [container] [db] [--yes] Restore a backup (safety backup taken first)
  restore test <file|container>       Prove a backup restores, without touching live data
  undo                                Reverse the last deploy or restore
  backup schedule <container> daily 02:00 Schedule backups (hourly | daily | weekly sun 03:00)
  backup unschedule <container>           Remove a schedule
  backup schedules                        List schedules

EXAMPLES:
  vigil status
  vigil restart api
  vigil logs api 100
  vigil deploy myapp
  vigil disk
  vigil health

Docs: https://vigilops.cloud/docs/
`);
  },
};

export const diagnoseCommand: CLICommand = {
  name: 'diagnose',
  description: 'Find out why a container is failing, and get a prompt for your coding agent',
  usage: 'vigil diagnose <container> [--prompt]',
  handler: async (args) => {
    const name = args.find((a) => !a.startsWith('-'));
    if (!name) {
      console.error('❌ Usage: vigil diagnose <container> [--prompt]');
      process.exit(1);
    }
    const { investigate, saveIncident, formatText, fixPrompt } = await import('../diagnose');
    const d = await investigate(name);
    saveIncident(d);
    console.log(args.includes('--prompt') ? fixPrompt(d) : formatText(d));
  },
};

export const incidentsCommand: CLICommand = {
  name: 'incidents',
  description: 'Incidents Vigil investigated, newest first',
  usage: 'vigil incidents [id] [--prompt]',
  handler: async (args) => {
    const { listIncidents, loadIncident, formatText, fixPrompt } = await import('../diagnose');
    const id = args.find((a) => !a.startsWith('-'));
    if (id) {
      const d = loadIncident(id);
      if (!d) throw new Error(`No incident ${id}`);
      console.log(args.includes('--prompt') ? fixPrompt(d) : formatText(d));
      return;
    }
    const list = listIncidents(20);
    if (list.length === 0) {
      console.log('\nNo incidents stored yet.\n');
      return;
    }
    console.log('\n🗂  INCIDENTS\n');
    for (const d of list) {
      console.log(`   ${d.id}  ${d.createdAt.slice(0, 16).replace('T', ' ')}  ${d.evidence.container.padEnd(24)} ${d.findings[0]?.title ?? 'no known pattern'}`);
    }
    console.log('\n   vigil incidents <id> --prompt   prints a prompt for your coding agent\n');
  },
};

export const reportCommand: CLICommand = {
  name: 'report',
  description: 'Monthly report: downtime, backups, fixes, alerts, deploys',
  usage: 'vigil report [last | YYYY-MM]   (default: this month so far)',
  handler: async (args) => {
    const { formatReport, loadMonth, monthOf, monthName, previousMonth } = await import('../report');
    const now = new Date();
    const thisMonth = monthOf(now);
    const month = !args[0] ? thisMonth : args[0] === 'last' ? previousMonth(thisMonth) : args[0];
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error('Usage: vigil report [last | YYYY-MM]');
    const s = loadMonth(month);
    if (!s) {
      console.log(`No report for ${monthName(month)} — Vigil was not recording on this server then.`);
      return;
    }
    console.log('\n' + formatReport(s, { partial: month === thisMonth, now }).replace(/[*`]/g, '') + '\n');
  },
};

export const securityCommand: CLICommand = {
  name: 'security',
  description: 'Look inside every container for signs of a break-in',
  usage: 'vigil security [auto-quarantine on|off]',
  handler: async (args) => {
    if (args[0] === 'auto-quarantine' || args[0] === 'autoquarantine') {
      const { autoQuarantine, setAutoQuarantine } = await import('../security/settings');
      const want = args[1]?.toLowerCase();
      if (want === 'on' || want === 'off') {
        setAutoQuarantine(want === 'on', 'server');
        await syncSchedules(); // tells VigilOps Cloud right away, when connected
        console.log(want === 'on'
          ? '\n🛑 Auto-quarantine is ON: when Vigil sees an unmistakable break-in (a disguised process, a program running from memory, a miner), it stops the container on its own and keeps it for inspection.\n'
          : '\n🙋 Auto-quarantine is OFF: Vigil alerts and offers a Quarantine button; you decide.\n');
        return;
      }
      if (want) throw new Error('Usage: vigil security auto-quarantine on|off');
      const s = autoQuarantine();
      const from = s.source === 'default' ? 'default (SECURITY_AUTO_QUARANTINE in .env)' : `set ${s.source === 'dashboard' ? 'on the dashboard' : 'on this server'} ${s.changedAt?.slice(0, 16).replace('T', ' ')}`;
      console.log(`\nAuto-quarantine: ${s.enabled ? 'ON' : 'OFF'} — ${from}\nChange it: vigil security auto-quarantine on|off\n`);
      return;
    }

    const { scan, securityPrompt } = await import('../security');
    console.log('\n🔐 Checking every container for signs of a break-in…\n');
    const r = await scan();
    if (!r.hostProcesses) {
      console.log('   ⚠️  Host processes are not visible here, so programs running from memory go unseen.');
      console.log('      Add `pid: host` to Vigil\'s docker-compose.yml.\n');
    }
    if (r.hits.length === 0) {
      console.log(`   ✅ No signs of a break-in in ${r.scanned} containers.\n`);
      return;
    }
    for (const { incident: i } of r.hits) {
      console.log(`   ${i.severity === 'high' ? '🚨' : '⚠️ '} ${i.container}  (${i.image})`);
      for (const f of i.findings) console.log(`      • ${f.title}\n        ${f.detail.slice(0, 200)}`);
      console.log('');
    }
    console.log('   The running watch keeps evidence and offers Quarantine in Telegram.');
    console.log(`   For your coding agent:\n\n${securityPrompt(r.hits[0].incident).split('\n').map((l) => `      ${l}`).join('\n')}\n`);
  },
};

export const commands: CLICommand[] = [
  reportCommand,
  securityCommand,
  diagnoseCommand,
  incidentsCommand,
  statusCommand,
  containersCommand,
  logsCommand,
  restartCommand,
  diskCommand,
  memoryCommand,
  healthCommand,
  appsCommand,
  deployCommand,
  backupCommand,
  backupsCommand,
  restoreCommand,
  undoCommand,
  appCommand,
  cloudCommand,
  versionCommand,
  helpCommand,
];

export function getCommand(name: string): CLICommand | undefined {
  return commands.find((c) => c.name === name);
}
