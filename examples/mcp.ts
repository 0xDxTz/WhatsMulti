/**
 * One WhatsApp number, handed to an AI agent as MCP tools over stdio.
 *
 * Point an agent host at this file and the agent can read what arrives on the
 * `support` session, wait for replies, and answer -- typing first, like a person.
 * Nothing else on the client is visible to it.
 *
 * stdout belongs to the protocol: log to stderr only, or the host sees garbage.
 *
 * Run (from an MCP host config): npx tsx examples/mcp.ts
 * Or, with no code at all:       npx whatsmulti-mcp   (see the README)
 */
import { WhatsMulti } from 'whatsmulti';
import { createMcpServer } from 'whatsmulti/mcp';

const client = new WhatsMulti({ storage: 'file', logLevel: 'warn' });

const mcp = createMcpServer({
    client,
    name: 'support-desk',
    sessions: ['support'],
    typing: true,
    instructions:
        'You answer customer messages on the company support number. Read with whatsapp_read_messages, ' +
        'reply with whatsapp_send_text, and never message a number that has not written to us first.',
});

await client.ensureSession('support');
await client.start('support');

// An unpaired session cannot be scanned from inside an agent host. Pair it once
// beforehand -- examples/pairing-code.ts -- and the credentials are reused from here on.
client
    .waitForState('support', 'open', { timeoutMs: 60_000 })
    .then(() => process.stderr.write('support session is open\n'))
    .catch(() => process.stderr.write('support session is not paired yet; run examples/pairing-code.ts\n'));

const shutdown = (): void => {
    mcp.close();
    void client.destroy().then(() => process.exit(0));
};
process.on('SIGINT', shutdown);

await mcp.serveStdio();
shutdown();
