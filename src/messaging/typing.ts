/**
 * How long a person would plausibly spend typing a message.
 *
 * Accounts that answer in zero milliseconds, every time, look like what they are. A
 * short "typing..." pause sized to the text, with jitter so no two are identical, is
 * the cheapest thing that makes automated replies read as human -- to the recipient
 * and to the server alike. It is not a guarantee against anything; it just stops
 * being the obvious tell.
 */
import type { AnyMessageContent } from '../compat/baileys.js';

export interface TypingOptions {
    /** A fixed duration; skips the estimate entirely. */
    readonly typingMs?: number | undefined;
    /** Typing speed for the estimate. Default 14 (roughly 160 words a minute). */
    readonly charsPerSecond?: number | undefined;
    /** Floor for the estimate. Default 600. */
    readonly minMs?: number | undefined;
    /** Ceiling for the estimate, so a long text is not minutes of "typing...". Default 8000. */
    readonly maxMs?: number | undefined;
    /** Fraction of the estimate to randomise by, each way. Default 0.25. */
    readonly jitter?: number | undefined;
}

/** The text a recipient would see typed: the body, or a caption. */
export function typedText(content: AnyMessageContent): string {
    const record = content as Record<string, unknown>;
    for (const key of ['text', 'caption']) {
        const value = record[key];
        if (typeof value === 'string') return value;
    }
    return '';
}

/** Milliseconds of "typing..." for `content`. `random` is injectable for tests. */
export function typingDelay(
    content: AnyMessageContent,
    options: TypingOptions = {},
    random: () => number = Math.random
): number {
    if (options.typingMs !== undefined) return Math.max(0, options.typingMs);

    const cps = options.charsPerSecond ?? 14;
    const min = options.minMs ?? 600;
    const max = Math.max(min, options.maxMs ?? 8_000);
    const jitter = Math.min(1, Math.max(0, options.jitter ?? 0.25));

    const base = (typedText(content).length / cps) * 1000;
    const varied = base * (1 + (random() * 2 - 1) * jitter);
    return Math.round(Math.min(max, Math.max(min, varied)));
}
