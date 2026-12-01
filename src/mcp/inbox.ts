/**
 * A bounded, in-memory log of recent text messages, for agents that need to read
 * what was said. The driver keeps no history and this package is not a message
 * store, so this is a window, not an archive: the oldest entry falls out when the
 * window is full, and a restart starts it empty.
 *
 * Each entry gets a monotonically increasing `seq`, so a reader can page forward
 * with `afterSeq` and never see the same message twice.
 */

export interface InboxMessage {
    readonly seq: number;
    readonly sessionId: string;
    readonly id: string;
    /** The chat JID: a person, a group or a channel. */
    readonly chat: string;
    /**
     * The same chat under its other identity, when the driver reports one. Baileys 7
     * addresses many one-to-one chats by LID (`...@lid`) and carries the phone-number
     * JID beside it, or the other way round; a filter matches either.
     */
    readonly chatAlt: string | null;
    /** `'me'` for our own messages; otherwise the sender JID (the participant, in a group). */
    readonly from: string;
    readonly fromMe: boolean;
    readonly pushName: string | null;
    readonly text: string;
    /** Unix milliseconds. */
    readonly timestamp: number;
}

export interface InboxQuery {
    readonly sessionId?: string | undefined;
    readonly chat?: string | undefined;
    /** Only entries with a larger `seq`. */
    readonly afterSeq?: number | undefined;
    /** The newest `limit` matches, oldest first. */
    readonly limit?: number | undefined;
    /** Our own outgoing messages are left out unless this is set. */
    readonly includeOwn?: boolean | undefined;
}

export interface ChatSummary {
    readonly sessionId: string;
    readonly chat: string;
    readonly chatAlt: string | null;
    /** The sender's push name, from their latest message, when they set one. */
    readonly name: string | null;
    readonly lastText: string;
    readonly lastFromMe: boolean;
    readonly lastSeq: number;
    readonly lastAt: number;
    /** Incoming messages after the query's `afterSeq`; all of them without one. */
    readonly incoming: number;
}

export class Inbox {
    readonly #capacity: number;
    readonly #entries: InboxMessage[] = [];
    #seq = 0;

    constructor(capacity: number) {
        if (!Number.isInteger(capacity) || capacity < 1) {
            throw new RangeError(`inbox capacity must be a positive integer, got ${capacity}`);
        }
        this.#capacity = capacity;
    }

    get size(): number {
        return this.#entries.length;
    }

    /** The `seq` of the newest entry, or 0 before the first. */
    get lastSeq(): number {
        return this.#seq;
    }

    push(message: Omit<InboxMessage, 'seq'>): InboxMessage {
        const entry = { ...message, seq: ++this.#seq };
        this.#entries.push(entry);
        if (this.#entries.length > this.#capacity) this.#entries.shift();
        return entry;
    }

    query(query: InboxQuery = {}): InboxMessage[] {
        const { sessionId, chat, afterSeq = 0, limit = 20, includeOwn = false } = query;
        const matches = this.#entries.filter(
            (m) =>
                m.seq > afterSeq &&
                (includeOwn || !m.fromMe) &&
                (sessionId === undefined || m.sessionId === sessionId) &&
                (chat === undefined || m.chat === chat || m.chatAlt === chat)
        );
        // After a cursor, page forward from it; without one, show the newest.
        return query.afterSeq === undefined ? matches.slice(-limit) : matches.slice(0, limit);
    }

    /**
     * One row per chat seen in the window, most recently active first: who it is,
     * the last thing said, and how many incoming messages arrived after `afterSeq`.
     */
    chats(
        query: { sessionId?: string | undefined; afterSeq?: number | undefined; limit?: number | undefined } = {}
    ): ChatSummary[] {
        const { sessionId, afterSeq = 0, limit = 20 } = query;
        const byChat = new Map<string, ChatSummary>();
        for (const m of this.#entries) {
            if (sessionId !== undefined && m.sessionId !== sessionId) continue;
            const key = `${m.sessionId}\u0000${m.chat}`;
            const previous = byChat.get(key);
            const incoming = (previous?.incoming ?? 0) + (!m.fromMe && m.seq > afterSeq ? 1 : 0);
            byChat.set(key, {
                sessionId: m.sessionId,
                chat: m.chat,
                chatAlt: m.chatAlt ?? previous?.chatAlt ?? null,
                name: (m.fromMe ? null : m.pushName) ?? previous?.name ?? null,
                lastText: m.text,
                lastFromMe: m.fromMe,
                lastSeq: m.seq,
                lastAt: m.timestamp,
                incoming,
            });
        }
        return [...byChat.values()].sort((a, b) => b.lastSeq - a.lastSeq).slice(0, limit);
    }

    clear(): void {
        this.#entries.length = 0;
    }
}

/**
 * The human-readable text of a message, or null when it has none (a reaction, a
 * receipt, a protocol message). Captions count: an image with a caption is, to a
 * reader, a message saying the caption.
 */
export function extractText(content: unknown): string | null {
    if (typeof content !== 'object' || content === null) return null;
    const message = content as Record<string, Record<string, unknown> | string | null | undefined>;

    if (typeof message['conversation'] === 'string' && message['conversation'] !== '') {
        return message['conversation'];
    }
    for (const key of ['extendedTextMessage', 'imageMessage', 'videoMessage', 'documentMessage']) {
        const inner = message[key];
        if (typeof inner !== 'object' || inner === null) continue;
        const text = key === 'extendedTextMessage' ? inner['text'] : inner['caption'];
        if (typeof text === 'string' && text !== '') return text;
    }
    // Disappearing and view-once messages wrap the real one a level down.
    for (const key of ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'documentWithCaptionMessage']) {
        const inner = message[key];
        if (typeof inner === 'object' && inner !== null) {
            const text = extractText(inner['message']);
            if (text !== null) return text;
        }
    }
    return null;
}
