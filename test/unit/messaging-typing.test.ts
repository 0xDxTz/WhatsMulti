import { afterEach, describe, expect, it, vi } from 'vitest';

import { WhatsMulti } from '../../src/client.js';
import { typedText, typingDelay } from '../../src/messaging/typing.js';
import { memoryStorage } from '../../src/storage/memory.js';
import { fakeDriver } from '../fixtures/fake-socket.js';

const mid = (): number => 0.5; // no jitter

describe('typingDelay', () => {
    it('scales with the text and clamps to the floor and ceiling', () => {
        expect(typingDelay({ text: 'x'.repeat(28) }, {}, mid)).toBe(2_000);
        expect(typingDelay({ text: 'ok' }, {}, mid)).toBe(600);
        expect(typingDelay({ text: 'x'.repeat(10_000) }, {}, mid)).toBe(8_000);
    });

    it('honours a fixed duration, speed and bounds', () => {
        expect(typingDelay({ text: 'anything' }, { typingMs: 1234 })).toBe(1234);
        expect(typingDelay({ text: 'anything' }, { typingMs: -5 })).toBe(0);
        expect(typingDelay({ text: 'x'.repeat(10) }, { charsPerSecond: 1, maxMs: 60_000 }, mid)).toBe(10_000);
        expect(typingDelay({ text: '' }, { minMs: 0 }, mid)).toBe(0);
    });

    it('jitters within the configured fraction', () => {
        const content = { text: 'x'.repeat(28) };
        expect(typingDelay(content, { jitter: 0.25 }, () => 0)).toBe(1_500);
        expect(typingDelay(content, { jitter: 0.25 }, () => 1)).toBe(2_500);
        expect(typingDelay(content, { jitter: 0 }, () => 1)).toBe(2_000);
    });

    it('reads captions, and nothing from content without text', () => {
        expect(typedText({ text: 'hi' })).toBe('hi');
        expect(typedText({ image: { url: 'x' }, caption: 'look' })).toBe('look');
        expect(typedText({ react: { text: '👍', key: {} } })).toBe('');
    });
});

describe('sendAsHuman', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    async function opened() {
        const driver = fakeDriver();
        const client = new WhatsMulti({ logLevel: 'silent', storage: memoryStorage(), socketFactory: driver.factory });
        await client.createSession('a');
        await client.start('a');
        await driver.last.open();
        return { client, driver };
    }

    it('shows typing, waits, pauses, then sends', async () => {
        const { client, driver } = await opened();
        vi.useFakeTimers();
        const sending = client.sendAsHuman('a', '628123456789', { text: 'halo' }, { typingMs: 1_500 });

        await vi.advanceTimersByTimeAsync(1_000);
        expect(driver.last.presence).toEqual([['composing', '628123456789@s.whatsapp.net']]);
        expect(driver.last.sent).toEqual([]);

        await vi.advanceTimersByTimeAsync(600);
        const sent = await sending;
        expect(sent.key.id).toBe('MSG1');
        expect(driver.last.presence.map(([type]) => type)).toEqual(['composing', 'paused']);
        expect(driver.last.sent).toEqual([['628123456789@s.whatsapp.net', { text: 'halo' }]]);
        vi.useRealTimers();
        await client.destroy();
    });

    it('still sends when presence fails', async () => {
        const { client, driver } = await opened();
        driver.last.presenceError = new Error('no presence');
        await client.sendAsHuman('a', '628123456789', { text: 'halo' }, { typingMs: 0 });
        expect(driver.last.sent).toHaveLength(1);
        await client.destroy();
    });

    it('aborts during the pause without sending, and still clears typing', async () => {
        const { client, driver } = await opened();
        const controller = new AbortController();
        const sending = client.sendAsHuman(
            'a',
            '628123456789',
            { text: 'halo' },
            {
                typingMs: 10_000,
                signal: controller.signal,
            }
        );
        await vi.waitFor(() => expect(driver.last.presence).toHaveLength(1));
        controller.abort(new Error('changed my mind'));
        await expect(sending).rejects.toThrow('changed my mind');
        expect(driver.last.presence.map(([type]) => type)).toEqual(['composing', 'paused']);
        expect(driver.last.sent).toEqual([]);
        await client.destroy();
    });

    it('rejects a bad recipient before showing anything', async () => {
        const { client, driver } = await opened();
        await expect(client.sendAsHuman('a', '0812', { text: 'x' })).rejects.toMatchObject({
            code: 'INVALID_PHONE_NUMBER',
        });
        expect(driver.last.presence).toEqual([]);
        await client.destroy();
    });
});
