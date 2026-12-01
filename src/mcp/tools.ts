/**
 * The tool catalogue, as `tools/list` reports it. Descriptions are written for the
 * model that reads them: what the tool does, when to reach for it, and what it does
 * not do.
 */

export type ToolName =
    | 'whatsapp_list_sessions'
    | 'whatsapp_session_status'
    | 'whatsapp_send_text'
    | 'whatsapp_read_messages'
    | 'whatsapp_list_chats'
    | 'whatsapp_wait_for_message'
    | 'whatsapp_pair';

export interface ToolDefinition {
    readonly name: ToolName;
    readonly title: string;
    readonly description: string;
    readonly inputSchema: {
        readonly type: 'object';
        readonly properties: Readonly<Record<string, unknown>>;
        readonly required?: readonly string[];
        readonly additionalProperties: false;
    };
    readonly annotations: {
        readonly readOnlyHint: boolean;
        readonly destructiveHint?: boolean;
        readonly idempotentHint?: boolean;
        readonly openWorldHint: boolean;
    };
}

const sessionId = { type: 'string', description: 'The session id, as listed by whatsapp_list_sessions.' };
const chat = {
    type: 'string',
    description: 'A phone number with country code and no "+" (e.g. 628123456789), or a full JID.',
};

export const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
    {
        name: 'whatsapp_list_sessions',
        title: 'List WhatsApp sessions',
        description:
            'Lists the WhatsApp accounts (sessions) available, with their connection state and own number. ' +
            'Only sessions in state "open" can send.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
        name: 'whatsapp_session_status',
        title: 'WhatsApp session status',
        description: 'Reports one session: its state, its own JID once connected, and how many sends are queued.',
        inputSchema: {
            type: 'object',
            properties: { sessionId },
            required: ['sessionId'],
            additionalProperties: false,
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
        name: 'whatsapp_send_text',
        title: 'Send a WhatsApp message',
        description:
            'Sends a text message from one session to a person or group. This reaches a real person and ' +
            'cannot be unsent: confirm the recipient and wording with the user first unless they asked for it.',
        inputSchema: {
            type: 'object',
            properties: {
                sessionId,
                to: chat,
                text: { type: 'string', description: 'The message body. Max 4096 characters.' },
                typing: {
                    type: 'boolean',
                    description: 'Show "typing..." for a human-plausible time before sending. Slower, more natural.',
                },
            },
            required: ['sessionId', 'to', 'text'],
            additionalProperties: false,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    {
        name: 'whatsapp_read_messages',
        title: 'Read recent WhatsApp messages',
        description:
            'Returns recent incoming text messages received since this server started, oldest first. ' +
            'Filter by session and chat. Pass the returned cursor as afterSeq next time to read only newer ones. ' +
            'This is a bounded in-memory window, not full chat history.',
        inputSchema: {
            type: 'object',
            properties: {
                sessionId,
                chat,
                afterSeq: { type: 'integer', minimum: 0, description: 'Only messages after this cursor.' },
                limit: { type: 'integer', minimum: 1, maximum: 200, default: 20 },
                includeOwn: { type: 'boolean', default: false, description: 'Include messages this account sent.' },
            },
            additionalProperties: false,
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
        name: 'whatsapp_list_chats',
        title: 'List recent WhatsApp chats',
        description:
            'Summarises the chats active since this server started, most recent first: who, the last message, ' +
            'and how many incoming messages arrived after afterSeq. Start here to see what needs an answer, ' +
            'then read one chat with whatsapp_read_messages.',
        inputSchema: {
            type: 'object',
            properties: {
                sessionId,
                afterSeq: { type: 'integer', minimum: 0, description: 'Count only messages after this cursor.' },
                limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
            },
            additionalProperties: false,
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
        name: 'whatsapp_wait_for_message',
        title: 'Wait for a WhatsApp message',
        description:
            'Blocks until a new incoming text message arrives (optionally from one session or chat), or until ' +
            'the timeout. Use it to wait for a reply after sending.',
        inputSchema: {
            type: 'object',
            properties: {
                sessionId,
                chat,
                timeoutMs: { type: 'integer', minimum: 1, maximum: 120_000, default: 30_000 },
            },
            additionalProperties: false,
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
        name: 'whatsapp_pair',
        title: 'Link a WhatsApp account',
        description:
            'Creates and starts a session if needed and returns an 8-character pairing code. The user enters it ' +
            'on their phone under Linked devices > Link with phone number. Only do this when the user asks.',
        inputSchema: {
            type: 'object',
            properties: {
                sessionId: { type: 'string', description: 'A new or existing session id, e.g. "personal".' },
                phoneNumber: {
                    type: 'string',
                    description: 'The number to link, with country code, digits only (e.g. 628123456789).',
                },
            },
            required: ['sessionId', 'phoneNumber'],
            additionalProperties: false,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
];
