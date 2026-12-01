#!/usr/bin/env node
/**
 * `whatsmulti-mcp` -- a ready-to-run MCP server over stdio, for wiring WhatsApp into
 * an agent host without writing any code:
 *
 *     { "command": "npx", "args": ["-y", "whatsmulti-mcp"],
 *       "env": { "WHATSMULTI_DIR": "/home/me/.whatsmulti" } }
 *
 * Configuration is environment-only, because that is what every MCP host can pass:
 *
 *   WHATSMULTI_DIR            session storage directory   (default ./.whatsmulti)
 *   WHATSMULTI_SESSIONS       comma-separated allow-list  (default: every stored one)
 *   WHATSMULTI_READONLY       "1" drops the send tool
 *   WHATSMULTI_ALLOW_PAIRING  "1" exposes whatsapp_pair
 *   WHATSMULTI_LOG_LEVEL      default "warn"; logs go to stderr, never stdout
 *
 * Every stored session is loaded and started at boot. stdout carries protocol frames
 * and nothing else -- a single stray line there corrupts the stream for the host.
 */
import { createRequire } from 'node:module';

import { WhatsMulti } from '../client.js';
import { isLogLevel } from '../logger.js';
import { createMcpServer } from '../mcp/index.js';
import { fileStorage } from '../storage/file.js';

const env = process.env;
const flag = (name: string): boolean => env[name] === '1' || env[name] === 'true';
const level = env['WHATSMULTI_LOG_LEVEL'] ?? 'warn';
const sessions = env['WHATSMULTI_SESSIONS']
    ?.split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');

const client = new WhatsMulti({
    storage: fileStorage({ path: env['WHATSMULTI_DIR'] ?? '.whatsmulti' }),
    logLevel: isLogLevel(level) ? level : 'warn',
});

const server = createMcpServer({
    client,
    name: 'whatsmulti',
    // dist/bin/mcp.js -> package.json; the file ships with every install.
    version: (createRequire(import.meta.url)('../../package.json') as { version: string }).version,
    readOnly: flag('WHATSMULTI_READONLY'),
    allowPairing: flag('WHATSMULTI_ALLOW_PAIRING'),
    ...(sessions === undefined ? {} : { sessions }),
});

const shutdown = (): void => {
    server.close();
    void client.destroy().finally(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

for (const session of await client.load()) {
    if (sessions !== undefined && !sessions.includes(session.sessionId)) continue;
    client.start(session.sessionId).catch((error: unknown) => {
        client.logger.warn({ sessionId: session.sessionId, error }, 'could not start a stored session');
    });
}

await server.serveStdio();
shutdown();
