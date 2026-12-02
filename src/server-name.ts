import os from 'os';

/**
 * The name this server goes by in messages. Several servers can report to one Telegram chat;
 * without a name on each message there is no telling which server an alert is about.
 * With host networking the container's hostname is the host's.
 */
export const SERVER_NAME = (process.env.VIGIL_SERVER_NAME ?? '').trim() || os.hostname();
