/**
 * The MCP entry point: every session on a client, exposed as tools an AI agent can
 * call over the Model Context Protocol.
 *
 * Like the REST server it is a thin shell over a `WhatsMulti` instance and owns no
 * session state of its own -- only a bounded inbox of recent text messages, because
 * an agent asking "what did they say?" needs an answer that the driver, which keeps no
 * history, cannot give.
 *
 * It speaks JSON-RPC 2.0 by hand rather than through an SDK, so `whatsmulti/mcp`
 * installs nothing, in keeping with the rest of the package. The surface is small on
 * purpose: `initialize`, `ping`, `tools/list` and `tools/call` are all a tool server
 * needs.
 *
 * Sending is the one call with consequences outside the process, so it is gated:
 * `readOnly` drops the send tool entirely, and `sessions` limits which numbers an
 * agent may act as at all.
 */
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';

import type { WhatsMulti } from '../client.js';
import { describeError, WhatsMultiError } from '../errors.js';
import type { EventMap, EventMeta } from '../events/types.js';
import { normalizeJid, parseJid } from '../messaging/jid.js';

import { extractText, Inbox, type InboxMessage } from './inbox.js';
import { TOOL_DEFINITIONS, type ToolDefinition, type ToolName } from './tools.js';

export { extractText, Inbox, type ChatSummary, type InboxMessage, type InboxQuery } from './inbox.js';
export { TOOL_DEFINITIONS, type ToolDefinition, type ToolName } from './tools.js';

/** The newest revision this server implements; older clients are answered in kind. */
export const MCP_PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const DEFAULT_INBOX_SIZE = 500;
const DEFAULT_WAIT_MS = 30_000;
const MAX_WAIT_MS = 120_000;
const MAX_TEXT_LENGTH = 4_096;

export interface McpServerOptions {
    readonly client: WhatsMulti;
    /** Reported to the agent as `serverInfo.name`. */
    readonly name?: string | undefined;
    readonly version?: string | undefined;
    /** Drops `whatsapp_send_text`. Reading, status and waiting still work. */
    readonly readOnly?: boolean | undefined;
    /**
     * The only session ids an agent may see or act as. Unset means every session on
     * the client. A session outside the list answers exactly like a missing one, so
     * its existence does not leak either.
     */
    readonly sessions?: readonly string[] | undefined;
    /**
     * Exposes `whatsapp_pair`, which creates and starts a session and returns a phone
     * pairing code. Off by default: linking a device is the user's decision, and an
     * agent that can do it unprompted can attach a number nobody meant to attach.
     */
    readonly allowPairing?: boolean | undefined;
    /**
     * Default for the send tool's `typing` argument: show "typing..." for a time sized
     * to the text before sending (see `client.sendAsHuman`). Off by default, since it
     * makes the tool call take that long.
     */
    readonly typing?: boolean | undefined;
    /** Recent text messages kept for `whatsapp_read_messages`, across every session. */
    readonly inboxSize?: number | undefined;
    /** Extra guidance handed to the agent in the `initialize` result. */
    readonly instructions?: string | undefined;
}

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
    readonly jsonrpc: '2.0';
    readonly id?: JsonRpcId | undefined;
    readonly method: string;
    readonly params?: unknown;
}

export type JsonRpcResponse =
    | { readonly jsonrpc: '2.0'; readonly id: JsonRpcId; readonly result: unknown }
    | {
          readonly jsonrpc: '2.0';
          readonly id: JsonRpcId;
          readonly error: { readonly code: number; readonly message: string; readonly data?: unknown };
      };

export interface ToolResult {
    readonly content: readonly { readonly type: 'text'; readonly text: string }[];
    readonly structuredContent?: Record<string, unknown> | undefined;
    readonly isError?: boolean | undefined;
}

export interface StdioOptions {
    readonly input?: Readable | undefined;
    readonly output?: Writable | undefined;
}

export interface McpServer {
    /** The tools this configuration exposes, as `tools/list` reports them. */
    readonly tools: readonly ToolDefinition[];
    readonly inbox: Inbox;
    /**
     * Handles one decoded JSON-RPC message. Resolves `undefined` for a notification,
     * which by definition gets no answer. Never rejects: every failure is an answer.
     */
    handle(message: unknown): Promise<JsonRpcResponse | undefined>;
    /** Calls one tool directly, as `tools/call` would. */
    callTool(name: string, args?: Record<string, unknown>): Promise<ToolResult>;
    /**
     * Serves newline-delimited JSON-RPC over a pair of streams, stdio by default.
     * Resolves when the input ends. Nothing but protocol frames is written to the
     * output -- which is why the client's logger must not point at stdout.
     */
    serveStdio(options?: StdioOptions): Promise<void>;
    /** Stops collecting messages. Idempotent; does not touch the client. */
    close(): void;
}

// JSON-RPC 2.0 reserved codes.
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

class ToolInputError extends Error {}

export function createMcpServer(options: McpServerOptions): McpServer {
    const { client } = options;
    const allowed = options.sessions === undefined ? undefined : new Set(options.sessions);
    const inbox = new Inbox(options.inboxSize ?? DEFAULT_INBOX_SIZE);
    const tools = TOOL_DEFINITIONS.filter(
        (tool) =>
            !(options.readOnly === true && tool.name === 'whatsapp_send_text') &&
            !(options.allowPairing !== true && tool.name === 'whatsapp_pair')
    );
    const toolNames = new Set<string>(tools.map((tool) => tool.name));

    const visible = (sessionId: string): boolean => allowed === undefined || allowed.has(sessionId);

    const collect = (data: EventMap['messages.upsert'], meta: EventMeta): void => {
        if (!visible(meta.sessionId)) return;
        for (const message of data.messages) {
            const chat = message.key.remoteJid;
            const text = extractText(message.message);
            if (typeof chat !== 'string' || text === null) continue;
            inbox.push({
                sessionId: meta.sessionId,
                id: message.key.id ?? '',
                chat,
                chatAlt: bareJid(message.key.remoteJidAlt),
                from: message.key.fromMe === true ? 'me' : (message.key.participant ?? chat),
                fromMe: message.key.fromMe === true,
                pushName: message.pushName ?? null,
                text,
                timestamp: toMillis(message.messageTimestamp) ?? meta.ts,
            });
        }
    };
    client.on('messages.upsert', collect);
    let closed = false;

    const requireSession = (args: Record<string, unknown>): string => {
        const sessionId = stringArg(args, 'sessionId');
        if (!visible(sessionId) || !client.has(sessionId)) {
            throw new WhatsMultiError('SESSION_NOT_FOUND', { sessionId });
        }
        return sessionId;
    };

    const sessionSummary = (sessionId: string): Record<string, unknown> => {
        const session = client.session(sessionId);
        return {
            id: sessionId,
            state: session.state,
            jid: bareJid(session.socket?.user?.id),
            queued: session.queueSize,
        };
    };

    const run: Record<ToolName, (args: Record<string, unknown>) => Promise<Record<string, unknown>>> = {
        whatsapp_list_sessions: () => Promise.resolve({ sessions: client.ids().filter(visible).map(sessionSummary) }),

        whatsapp_session_status: (args) => Promise.resolve(sessionSummary(requireSession(args))),

        whatsapp_send_text: async (args) => {
            const sessionId = requireSession(args);
            const to = toJid(stringArg(args, 'to'));
            const text = stringArg(args, 'text');
            if (text.length > MAX_TEXT_LENGTH) {
                throw new ToolInputError(`text is longer than ${MAX_TEXT_LENGTH} characters`);
            }
            const typing = args['typing'] === undefined ? options.typing === true : args['typing'] === true;
            const sent = typing
                ? await client.sendAsHuman(sessionId, to, { text })
                : await client.send(sessionId, to, { text });
            return { sent: true, sessionId, to, id: sent.key.id ?? null };
        },

        whatsapp_read_messages: (args) => {
            const sessionId = optionalStringArg(args, 'sessionId');
            if (sessionId !== undefined) requireSession(args);
            const chat = optionalStringArg(args, 'chat');
            const messages = inbox.query({
                ...(sessionId === undefined ? {} : { sessionId }),
                ...(chat === undefined ? {} : { chat: toJid(chat) }),
                ...(args['afterSeq'] === undefined ? {} : { afterSeq: intArg(args, 'afterSeq', 0) }),
                limit: intArg(args, 'limit', 20, 1, 200),
                includeOwn: args['includeOwn'] === true,
            });
            return Promise.resolve({ messages, cursor: messages.at(-1)?.seq ?? inbox.lastSeq });
        },

        whatsapp_list_chats: (args) => {
            const sessionId = optionalStringArg(args, 'sessionId');
            if (sessionId !== undefined) requireSession(args);
            const chats = inbox.chats({
                ...(args['afterSeq'] === undefined ? {} : { afterSeq: intArg(args, 'afterSeq', 0) }),
                limit: intArg(args, 'limit', 20, 1, 100),
                ...(sessionId === undefined ? {} : { sessionId }),
            });
            return Promise.resolve({ chats, cursor: inbox.lastSeq });
        },

        whatsapp_wait_for_message: async (args) => {
            const sessionId = optionalStringArg(args, 'sessionId');
            if (sessionId !== undefined) requireSession(args);
            const chatArg = optionalStringArg(args, 'chat');
            const chat = chatArg === undefined ? undefined : toJid(chatArg);
            const timeoutMs = intArg(args, 'timeoutMs', DEFAULT_WAIT_MS, 1, MAX_WAIT_MS);
            const since = inbox.lastSeq;
            const match = (m: InboxMessage): boolean =>
                !m.fromMe &&
                (sessionId === undefined || m.sessionId === sessionId) &&
                (chat === undefined || m.chat === chat || m.chatAlt === chat);

            try {
                await client.waitFor('messages.upsert', {
                    timeoutMs,
                    ...(sessionId === undefined ? {} : { sessionId }),
                    // The inbox listener was attached first, so by the time this
                    // filter runs the batch is already in it.
                    filter: () => inbox.query({ afterSeq: since, includeOwn: false, limit: 200 }).some(match),
                });
            } catch (error) {
                if (error instanceof WhatsMultiError && error.code === 'TIMEOUT') {
                    return { timedOut: true, messages: [], cursor: inbox.lastSeq };
                }
                throw error;
            }
            const messages = inbox.query({ afterSeq: since, includeOwn: false, limit: 200 }).filter(match);
            return { timedOut: false, messages, cursor: inbox.lastSeq };
        },

        whatsapp_pair: async (args) => {
            const sessionId = stringArg(args, 'sessionId');
            if (!visible(sessionId)) throw new WhatsMultiError('SESSION_NOT_FOUND', { sessionId });
            const phoneNumber = stringArg(args, 'phoneNumber');
            const session = await client.ensureSession(sessionId);
            if (session.state === 'open') return { sessionId, alreadyPaired: true };

            // Attached before start() so the first QR cannot slip past, and marked
            // handled at once so a start() that throws does not leave it to reject,
            // unobserved, thirty seconds later.
            const firstQr = client.waitFor('qr', { sessionId, timeoutMs: 30_000 });
            firstQr.catch(() => undefined);
            if (session.state === 'idle' || session.state === 'closed') await client.start(sessionId);
            if (session.state !== 'awaiting_scan') await firstQr;
            const code = await client.requestPairingCode(sessionId, phoneNumber);
            return {
                sessionId,
                code,
                hint: 'On the phone: WhatsApp > Linked devices > Link with phone number, then enter this code.',
            };
        },
    };

    const callTool = async (name: string, args: Record<string, unknown> = {}): Promise<ToolResult> => {
        if (!toolNames.has(name)) return errorResult(`unknown tool: ${name}`);
        try {
            const result = await run[name as ToolName](args);
            return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
        } catch (error) {
            if (error instanceof WhatsMultiError) {
                return errorResult(`${error.code}: ${error.message}`, { code: error.code, retryable: error.retryable });
            }
            if (error instanceof ToolInputError) return errorResult(error.message);
            return errorResult(describeError(error));
        }
    };

    const handle = async (message: unknown): Promise<JsonRpcResponse | undefined> => {
        if (!isRequest(message)) {
            return rpcError(idOf(message), INVALID_REQUEST, 'not a JSON-RPC 2.0 request');
        }
        const { id, method } = message;
        const params = isObject(message.params) ? message.params : {};
        // A notification -- no id -- is never answered, whatever it was.
        const reply = (result: unknown): JsonRpcResponse | undefined =>
            id === undefined ? undefined : { jsonrpc: '2.0', id, result };

        switch (method) {
            case 'initialize': {
                const requested = typeof params['protocolVersion'] === 'string' ? params['protocolVersion'] : '';
                return reply({
                    protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : MCP_PROTOCOL_VERSION,
                    capabilities: { tools: { listChanged: false } },
                    serverInfo: { name: options.name ?? 'whatsmulti', version: options.version ?? '0.0.0' },
                    instructions:
                        options.instructions ??
                        'WhatsApp sessions managed by whatsmulti. Phone numbers may be given as digits ' +
                            '(country code first, no +) or as full JIDs. Use whatsapp_read_messages with the ' +
                            'returned cursor as afterSeq to page forward without repeats.',
                });
            }
            case 'ping':
                return reply({});
            case 'tools/list':
                return reply({ tools });
            case 'tools/call': {
                if (typeof params['name'] !== 'string') {
                    return id === undefined ? undefined : rpcError(id, INVALID_PARAMS, 'tools/call needs a name');
                }
                const args = isObject(params['arguments']) ? params['arguments'] : {};
                return reply(await callTool(params['name'], args));
            }
            default:
                if (method.startsWith('notifications/') || id === undefined) return undefined;
                return rpcError(id, METHOD_NOT_FOUND, `method not found: ${method}`);
        }
    };

    const serveStdio = async (stdio: StdioOptions = {}): Promise<void> => {
        const input = stdio.input ?? process.stdin;
        const output = stdio.output ?? process.stdout;
        const lines = createInterface({ input, crlfDelay: Infinity });
        const write = (response: JsonRpcResponse | undefined): void => {
            if (response !== undefined) output.write(`${JSON.stringify(response)}\n`);
        };
        const pending = new Set<Promise<void>>();

        for await (const line of lines) {
            if (line.trim() === '') continue;
            let decoded: unknown;
            try {
                decoded = JSON.parse(line);
            } catch {
                write(rpcError(null, PARSE_ERROR, 'invalid JSON'));
                continue;
            }
            // Requests run concurrently: a long whatsapp_wait_for_message must not
            // hold up a ping or a send queued behind it.
            const task = handle(decoded).then(write);
            pending.add(task);
            void task.finally(() => pending.delete(task));
        }
        await Promise.all(pending);
    };

    return {
        tools,
        inbox,
        handle,
        callTool,
        serveStdio,
        close() {
            if (closed) return;
            closed = true;
            client.off('messages.upsert', collect);
        },
    };
}

// ------------------------------------------------------------------------ helpers

function errorResult(text: string, structured?: Record<string, unknown>): ToolResult {
    return {
        content: [{ type: 'text', text }],
        isError: true,
        ...(structured === undefined ? {} : { structuredContent: structured }),
    };
}

function rpcError(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
    return { jsonrpc: '2.0', id, error: { code, message } };
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRequest(value: unknown): value is JsonRpcRequest {
    if (!isObject(value) || value['jsonrpc'] !== '2.0' || typeof value['method'] !== 'string') return false;
    const id = value['id'];
    return id === undefined || id === null || typeof id === 'string' || typeof id === 'number';
}

function idOf(value: unknown): JsonRpcId {
    if (!isObject(value)) return null;
    const id = value['id'];
    return typeof id === 'string' || typeof id === 'number' ? id : null;
}

function stringArg(args: Record<string, unknown>, key: string): string {
    const value = args[key];
    if (typeof value !== 'string' || value.trim() === '') throw new ToolInputError(`${key} must be a non-empty string`);
    return value.trim();
}

function optionalStringArg(args: Record<string, unknown>, key: string): string | undefined {
    return args[key] === undefined ? undefined : stringArg(args, key);
}

function intArg(args: Record<string, unknown>, key: string, fallback: number, min = 0, max = Infinity): number {
    const value = args[key];
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
        throw new ToolInputError(`${key} must be an integer between ${min} and ${max}`);
    }
    return value;
}

/** Digits or a JID in, a JID out; the message names the argument rather than a parser. */
function toJid(input: string): string {
    try {
        return normalizeJid(input);
    } catch (error) {
        throw new ToolInputError(`not a usable phone number or JID: ${describeError(error)}`);
    }
}

/** A JID without its device suffix, or null for anything that is not one. */
function bareJid(input: string | null | undefined): string | null {
    if (typeof input !== 'string') return null;
    const parsed = parseJid(input);
    return parsed === null ? null : `${parsed.user}@${parsed.server}`;
}

function toMillis(value: unknown): number | undefined {
    if (typeof value === 'number') return value * 1000;
    if (typeof value === 'bigint') return Number(value) * 1000;
    // protobuf Long
    if (isObject(value) && typeof value['toNumber'] === 'function') {
        return (value['toNumber'] as () => number)() * 1000;
    }
    return undefined;
}
