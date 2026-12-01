import { PassThrough } from 'node:stream';

import { afterEach, describe, expect, it } from 'vitest';

import { WhatsMulti } from '../../src/client.js';
import { createMcpServer, extractText, Inbox, type McpServerOptions } from '../../src/mcp/index.js';
import { memoryStorage } from '../../src/storage/memory.js';
import { fakeDriver, type FakeDriver } from '../fixtures/fake-socket.js';

const clients: WhatsMulti[] = [];

async function setup(
    options: Omit<McpServerOptions, 'client'> = {}
): Promise<{ client: WhatsMulti; driver: FakeDriver; mcp: ReturnType<typeof createMcpServer> }> {
    const driver = fakeDriver();
    const client = new WhatsMulti({ logLevel: 'silent', storage: memoryStorage(), socketFactory: driver.factory });
    clients.push(client);
    const mcp = createMcpServer({ client, version: '9.9.9', ...options });
    await client.createSession('a');
    await client.start('a');
    await driver.last.open();
    return { client, driver, mcp };
}

function incoming(driver: FakeDriver, from: string, text: string, id = `IN-${text}`): Promise<void> {
    return driver.last.deliver({
        'messages.upsert': {
            type: 'notify',
            messages: [
                {
                    key: { remoteJid: from, id, fromMe: false },
                    message: { conversation: text },
                    messageTimestamp: 1_700_000_000,
                    pushName: 'Budi',
                },
            ],
        },
    } as never);
}

const call = (mcp: ReturnType<typeof createMcpServer>, name: string, args: Record<string, unknown> = {}) =>
    mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });

afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.destroy()));
});

describe('protocol', () => {
    it('negotiates initialize and answers ping', async () => {
        const { mcp } = await setup();
        const init = await mcp.handle({
            jsonrpc: '2.0',
            id: 0,
            method: 'initialize',
            params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } },
        });
        expect(init).toMatchObject({
            id: 0,
            result: {
                protocolVersion: '2025-03-26',
                capabilities: { tools: {} },
                serverInfo: { name: 'whatsmulti', version: '9.9.9' },
            },
        });
        expect(await mcp.handle({ jsonrpc: '2.0', id: 'p', method: 'ping' })).toEqual({
            jsonrpc: '2.0',
            id: 'p',
            result: {},
        });
    });

    it('falls back to its own version for an unknown one', async () => {
        const { mcp } = await setup();
        const init = await mcp.handle({
            jsonrpc: '2.0',
            id: 0,
            method: 'initialize',
            params: { protocolVersion: 'x' },
        });
        expect(init).toMatchObject({ result: { protocolVersion: '2025-06-18' } });
    });

    it('never answers a notification, and rejects unknown methods and bad frames', async () => {
        const { mcp } = await setup();
        expect(await mcp.handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined();
        expect(await mcp.handle({ jsonrpc: '2.0', id: 2, method: 'resources/list' })).toMatchObject({
            error: { code: -32601 },
        });
        expect(await mcp.handle({ id: 3, method: 'ping' })).toMatchObject({ id: 3, error: { code: -32600 } });
        expect(await mcp.handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: {} })).toMatchObject({
            error: { code: -32602 },
        });
    });

    it('gates the tool list on readOnly and allowPairing', async () => {
        const names = async (o: Omit<McpServerOptions, 'client'>) => (await setup(o)).mcp.tools.map((t) => t.name);
        expect(await names({})).toContain('whatsapp_send_text');
        expect(await names({})).not.toContain('whatsapp_pair');
        expect(await names({ readOnly: true })).not.toContain('whatsapp_send_text');
        expect(await names({ allowPairing: true })).toContain('whatsapp_pair');

        const { mcp } = await setup({ readOnly: true });
        const result = await mcp.callTool('whatsapp_send_text', { sessionId: 'a', to: '628123456789', text: 'x' });
        expect(result.isError).toBe(true);
    });
});

describe('tools', () => {
    it('lists sessions and reports status', async () => {
        const { mcp } = await setup();
        const listed = await mcp.callTool('whatsapp_list_sessions');
        expect(listed.structuredContent).toEqual({ sessions: [{ id: 'a', state: 'open', jid: null, queued: 0 }] });
        const status = await mcp.callTool('whatsapp_session_status', { sessionId: 'a' });
        expect(status.structuredContent).toMatchObject({ id: 'a', state: 'open' });
    });

    it('hides sessions outside the allow-list as if they did not exist', async () => {
        const { client, mcp } = await setup({ sessions: ['b'] });
        expect(client.has('a')).toBe(true);
        expect((await mcp.callTool('whatsapp_list_sessions')).structuredContent).toEqual({ sessions: [] });
        const status = await mcp.callTool('whatsapp_session_status', { sessionId: 'a' });
        expect(status).toMatchObject({ isError: true, structuredContent: { code: 'SESSION_NOT_FOUND' } });
    });

    it('sends text to a phone number', async () => {
        const { driver, mcp } = await setup();
        const result = await call(mcp, 'whatsapp_send_text', { sessionId: 'a', to: '628123456789', text: 'halo' });
        expect(result).toMatchObject({
            result: { structuredContent: { sent: true, to: '628123456789@s.whatsapp.net', id: 'MSG1' } },
        });
        expect(driver.last.sent).toEqual([['628123456789@s.whatsapp.net', { text: 'halo' }]]);
    });

    it('can type before sending', async () => {
        const { driver, mcp } = await setup();
        await mcp.callTool('whatsapp_send_text', { sessionId: 'a', to: '628123456789', text: 'ok', typing: true });
        expect(driver.last.presence.map(([type]) => type)).toEqual(['composing', 'paused']);
        expect(driver.last.sent).toHaveLength(1);
    });

    it('reports bad input as a tool error, not a protocol error', async () => {
        const { mcp } = await setup();
        const empty = await mcp.callTool('whatsapp_send_text', { sessionId: 'a', to: '628123456789', text: '  ' });
        expect(empty).toMatchObject({ isError: true });
        expect(empty.content[0]?.text).toContain('text');
        const badJid = await mcp.callTool('whatsapp_send_text', { sessionId: 'a', to: 'x@nowhere', text: 'hi' });
        expect(badJid).toMatchObject({ isError: true });
        const national = await mcp.callTool('whatsapp_send_text', { sessionId: 'a', to: '08123456789', text: 'hi' });
        expect(national.content[0]?.text).toContain('national format');
        const unknown = await mcp.callTool('nope');
        expect(unknown).toMatchObject({ isError: true });
    });

    it('reads incoming messages and pages with the cursor', async () => {
        const { driver, mcp } = await setup();
        await incoming(driver, '628111000111@s.whatsapp.net', 'one');
        await incoming(driver, '628222000222@s.whatsapp.net', 'two');

        const all = await mcp.callTool('whatsapp_read_messages', {});
        const body = all.structuredContent as { messages: { text: string; pushName: string }[]; cursor: number };
        expect(body.messages.map((m) => m.text)).toEqual(['one', 'two']);
        expect(body.messages[0]?.pushName).toBe('Budi');

        await incoming(driver, '628111000111@s.whatsapp.net', 'three');
        const next = await mcp.callTool('whatsapp_read_messages', { afterSeq: body.cursor });
        expect((next.structuredContent as { messages: { text: string }[] }).messages.map((m) => m.text)).toEqual([
            'three',
        ]);

        const oneChat = await mcp.callTool('whatsapp_read_messages', { chat: '628111000111' });
        expect((oneChat.structuredContent as { messages: unknown[] }).messages).toHaveLength(2);
    });

    it('summarises chats, most recent first, counting incoming after a cursor', async () => {
        const { driver, mcp } = await setup();
        await incoming(driver, '628111000111@s.whatsapp.net', 'one');
        await incoming(driver, '628222000222@s.whatsapp.net', 'two');
        await incoming(driver, '628111000111@s.whatsapp.net', 'three');

        const all = (await mcp.callTool('whatsapp_list_chats', {})).structuredContent as {
            chats: { chat: string; lastText: string; incoming: number; name: string | null }[];
            cursor: number;
        };
        expect(all.chats.map((c) => [c.chat, c.lastText, c.incoming])).toEqual([
            ['628111000111@s.whatsapp.net', 'three', 2],
            ['628222000222@s.whatsapp.net', 'two', 1],
        ]);
        expect(all.chats[0]?.name).toBe('Budi');

        await incoming(driver, '628222000222@s.whatsapp.net', 'four');
        const since = (await mcp.callTool('whatsapp_list_chats', { afterSeq: all.cursor, limit: 1 }))
            .structuredContent as { chats: { lastText: string; incoming: number }[] };
        expect(since.chats).toEqual([expect.objectContaining({ lastText: 'four', incoming: 1 })]);
    });

    it('matches a chat by its phone-number JID when it arrives addressed by LID', async () => {
        const { driver, mcp } = await setup();
        await driver.last.deliver({
            'messages.upsert': {
                type: 'notify',
                messages: [
                    {
                        key: {
                            remoteJid: '123456789012345@lid',
                            remoteJidAlt: '628444000444@s.whatsapp.net',
                            id: 'L1',
                            fromMe: false,
                        },
                        message: { conversation: 'via lid' },
                    },
                ],
            },
        } as never);
        const byPhone = await mcp.callTool('whatsapp_read_messages', { chat: '628444000444' });
        const byLid = await mcp.callTool('whatsapp_read_messages', { chat: '123456789012345@lid' });
        for (const result of [byPhone, byLid]) {
            expect((result.structuredContent as { messages: { text: string }[] }).messages.map((m) => m.text)).toEqual([
                'via lid',
            ]);
        }
    });

    it('waits for the next incoming message, and times out cleanly', async () => {
        const { client, driver, mcp } = await setup();
        const waiting = mcp.callTool('whatsapp_wait_for_message', { chat: '628333000333', timeoutMs: 1_000 });
        await incoming(driver, '628999000999@s.whatsapp.net', 'other chat');
        await incoming(driver, '628333000333@s.whatsapp.net', 'the reply');
        const result = (await waiting).structuredContent as { timedOut: boolean; messages: { text: string }[] };
        expect(result.timedOut).toBe(false);
        expect(result.messages.map((m) => m.text)).toEqual(['the reply']);

        const timedOut = await mcp.callTool('whatsapp_wait_for_message', { timeoutMs: 5 });
        expect(timedOut.structuredContent).toMatchObject({ timedOut: true, messages: [] });
        expect(client.listenerCount('messages.upsert')).toBe(1);
    });

    it('pairs a new session with a phone code', async () => {
        const { driver, mcp } = await setup({ allowPairing: true });
        const pairing = mcp.callTool('whatsapp_pair', { sessionId: 'new', phoneNumber: '628123456789' });
        await vi_waitFor(() => driver.sockets.length === 2);
        await driver.last.qr();
        const result = await pairing;
        expect(result.structuredContent).toMatchObject({ sessionId: 'new', code: 'ABCD-1234' });
        expect(driver.last.pairingRequests).toEqual(['628123456789']);
    });

    it('stops collecting on close', async () => {
        const { client, driver, mcp } = await setup();
        mcp.close();
        mcp.close();
        await incoming(driver, '628111000111@s.whatsapp.net', 'late');
        expect(mcp.inbox.size).toBe(0);
        expect(client.listenerCount('messages.upsert')).toBe(0);
    });
});

describe('stdio transport', () => {
    it('serves newline-delimited JSON-RPC and survives garbage', async () => {
        const { mcp } = await setup();
        const input = new PassThrough();
        const output = new PassThrough();
        const chunks: string[] = [];
        output.on('data', (chunk: Buffer) => chunks.push(chunk.toString()));

        const served = mcp.serveStdio({ input, output });
        input.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
        input.write('not json\n\n');
        input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
        input.end('{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n');
        await served;

        const frames = chunks
            .join('')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as { id: unknown; error?: { code: number } });
        expect(frames).toHaveLength(3);
        expect(frames.find((f) => f.id === null)?.error?.code).toBe(-32700);
        expect(frames.map((f) => f.id)).toEqual(expect.arrayContaining([1, 2, null]));
    });
});

describe('inbox', () => {
    it('is bounded and numbers every entry', () => {
        const inbox = new Inbox(2);
        const base = {
            sessionId: 'a',
            id: '',
            chat: 'c',
            chatAlt: null,
            from: 'c',
            fromMe: false,
            pushName: null,
            timestamp: 0,
        };
        inbox.push({ ...base, text: '1' });
        inbox.push({ ...base, text: '2' });
        inbox.push({ ...base, text: '3', fromMe: true });
        expect(inbox.size).toBe(2);
        expect(inbox.lastSeq).toBe(3);
        expect(inbox.query().map((m) => m.text)).toEqual(['2']);
        expect(inbox.query({ includeOwn: true }).map((m) => m.seq)).toEqual([2, 3]);
        expect(() => new Inbox(0)).toThrow(RangeError);
    });
});

describe('extractText', () => {
    it.each([
        [{ conversation: 'plain' }, 'plain'],
        [{ extendedTextMessage: { text: 'with link' } }, 'with link'],
        [{ imageMessage: { caption: 'a photo' } }, 'a photo'],
        [{ ephemeralMessage: { message: { conversation: 'vanishing' } } }, 'vanishing'],
        [{ viewOnceMessageV2: { message: { videoMessage: { caption: 'once' } } } }, 'once'],
        [{ reactionMessage: { text: '👍' } }, null],
        [{ imageMessage: {} }, null],
        [null, null],
    ])('%j -> %s', (content, expected) => {
        expect(extractText(content)).toBe(expected);
    });
});

async function vi_waitFor(condition: () => boolean, timeoutMs = 1_000): Promise<void> {
    const start = Date.now();
    while (!condition()) {
        if (Date.now() - start > timeoutMs) throw new Error('condition not met');
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}
