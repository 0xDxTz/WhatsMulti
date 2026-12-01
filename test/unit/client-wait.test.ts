import { describe, expect, it } from 'vitest';

import { WhatsMulti } from '../../src/client.js';
import { memoryStorage } from '../../src/storage/memory.js';
import { fakeDriver } from '../fixtures/fake-socket.js';

function setup(): { client: WhatsMulti; driver: ReturnType<typeof fakeDriver> } {
    const driver = fakeDriver();
    const client = new WhatsMulti({ logLevel: 'silent', storage: memoryStorage(), socketFactory: driver.factory });
    return { client, driver };
}

describe('waitFor', () => {
    it('resolves with the next matching event and detaches', async () => {
        const { client, driver } = setup();
        await client.createSession('a');

        const qr = client.waitFor('qr', { sessionId: 'a' });
        await client.start('a');
        await driver.last.qr('first');

        const { data, meta } = await qr;
        expect(data.qr).toBe('first');
        expect(meta.sessionId).toBe('a');
        expect(client.listenerCount('qr')).toBe(0);
        await client.destroy();
    });

    it('ignores other sessions and filtered-out events', async () => {
        const { client, driver } = setup();
        await client.createSession('a');
        await client.createSession('b');

        const wanted = client.waitFor('qr', { sessionId: 'b', filter: ({ qr }) => qr === 'two' });
        await client.start('a');
        await driver.last.qr('one');
        await client.start('b');
        await driver.last.qr('one');
        await driver.last.qr('two');

        const { data, meta } = await wanted;
        expect([meta.sessionId, data.qr]).toEqual(['b', 'two']);
        await client.destroy();
    });

    it('rejects with TIMEOUT and detaches', async () => {
        const { client } = setup();
        await expect(client.waitFor('qr', { timeoutMs: 10 })).rejects.toMatchObject({ code: 'TIMEOUT' });
        expect(client.listenerCount('qr')).toBe(0);
    });

    it('rejects on abort, including an already-aborted signal', async () => {
        const { client } = setup();
        const controller = new AbortController();
        const pending = client.waitFor('qr', { signal: controller.signal });
        controller.abort(new Error('stop'));
        await expect(pending).rejects.toThrow('stop');
        await expect(client.waitFor('qr', { signal: AbortSignal.abort(new Error('early')) })).rejects.toThrow('early');
        expect(client.listenerCount('qr')).toBe(0);
    });

    it('rejects when the filter throws', async () => {
        const { client, driver } = setup();
        await client.createSession('a');
        const pending = client.waitFor('qr', {
            filter: () => {
                throw new Error('bad filter');
            },
        });
        await client.start('a');
        await driver.last.qr();
        await expect(pending).rejects.toThrow('bad filter');
        await client.destroy();
    });
});

describe('waitForState', () => {
    it('resolves immediately when the session is already there', async () => {
        const { client } = setup();
        await client.createSession('a');
        await expect(client.waitForState('a', 'idle')).resolves.toBeUndefined();
    });

    it('resolves once the session opens', async () => {
        const { client, driver } = setup();
        await client.createSession('a');
        const opened = client.waitForState('a', 'open', { timeoutMs: 1_000 });
        await client.start('a');
        await driver.last.open();
        await expect(opened).resolves.toBeUndefined();
        expect(client.session('a').state).toBe('open');
        await client.destroy();
    });

    it('rejects when the session lands in a different terminal state', async () => {
        const { client, driver } = setup();
        await client.createSession('a');
        await client.start('a');
        await driver.last.open();
        const pending = client.waitForState('a', 'closed');
        await driver.last.close(401, 'logged out');
        await expect(pending).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
        await client.destroy();
    });
});
