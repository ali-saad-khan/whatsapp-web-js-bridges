'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createOutboxWorker } = require('./outbox');

const item = (n, over = {}) => ({ id: String(n).repeat(32), phone: '92300123456' + n, text: 'Hi! https://zone.example/v/' + n, ...over });

function setup(over = {}) {
    const acks = [], sends = [], logs = [];
    let t = 0;
    const w = createOutboxWorker({
        fetchOutbox: over.fetchOutbox || (async () => over.items || []),
        ack: async (id, status) => { if (over.ackThrows) throw new Error('x'); acks.push([id, status]); },
        hasWhatsApp: over.hasWhatsApp || (async () => true),
        send: over.send || (async (phone, text) => { sends.push([phone, text]); }),
        sleep: async () => {}, now: () => t, log: (s) => logs.push(s), gapMs: () => 0,
        ...(over.opts || {}),
    });
    return { w, acks, sends, logs, advance: (ms) => { t += ms; } };
}

test('sends each message and reports it as sent', async () => {
    const { w, acks, sends } = setup({ items: [item(1), item(2)] });
    assert.strictEqual(await w.tick(), 2);
    assert.strictEqual(sends.length, 2);
    assert.deepStrictEqual(acks.map((a) => a[1]), ['sent', 'sent']);
});

test('a number that is not on WhatsApp is reported failed and nothing is sent', async () => {
    const { w, acks, sends } = setup({ items: [item(1)], hasWhatsApp: async () => false });
    await w.tick();
    assert.strictEqual(sends.length, 0);
    assert.deepStrictEqual(acks, [[item(1).id, 'failed']]);
});

test('a failed lookup or send is reported failed, never thrown', async () => {
    let r = setup({ items: [item(1)], hasWhatsApp: async () => { throw new Error('x'); } });
    await r.w.tick();
    assert.deepStrictEqual(r.acks.map((a) => a[1]), ['failed']);
    r = setup({ items: [item(1)], send: async () => { throw new Error('x'); } });
    await r.w.tick();
    assert.deepStrictEqual(r.acks.map((a) => a[1]), ['failed']);
});

test('keeps going when the portal cannot be reached, and when reporting fails', async () => {
    let r = setup({ fetchOutbox: async () => { throw new Error('down'); } });
    assert.strictEqual(await r.w.tick(), 'unreachable');
    r = setup({ items: [item(1)], ackThrows: true });
    assert.strictEqual(await r.w.tick(), 1);
    assert.strictEqual(r.sends.length, 1);
});

test('skips malformed items instead of sending them', async () => {
    const bad = [item(1, { phone: '12' }), item(2, { text: '' }), item(3, { id: 'short' }), item(4, { text: 'x'.repeat(2000) }), null];
    const { w, sends, acks } = setup({ items: bad });
    assert.strictEqual(await w.tick(), 0);
    assert.strictEqual(sends.length + acks.length, 0);
});

test('stops sending at the hourly cap and tells the customer it failed; the cap frees up later', async () => {
    const r = setup({ items: [item(1), item(2), item(3)], opts: { perHour: 2, perDay: 100 } });
    await r.w.tick();
    assert.deepStrictEqual(r.acks.map((a) => a[1]), ['sent', 'sent', 'failed']);
    r.advance(61 * 60 * 1000);
    r.acks.length = 0;
    await r.w.tick();
    assert.deepStrictEqual(r.acks.map((a) => a[1]), ['sent', 'sent', 'failed']);
});

test('enforces the daily cap too', async () => {
    const r = setup({ items: [item(1)], opts: { perHour: 100, perDay: 3 } });
    for (let i = 0; i < 4; i++) { await r.w.tick(); r.advance(2 * 3600e3); }
    assert.deepStrictEqual(r.acks.map((a) => a[1]), ['sent', 'sent', 'sent', 'failed']);
});

test('does not run two rounds at once', async () => {
    let release;
    const gate = new Promise((res) => { release = res; });
    const r = setup({ fetchOutbox: async () => { await gate; return []; } });
    const first = r.w.tick();
    assert.strictEqual(await r.w.tick(), 'busy');
    release();
    await first;
});

test('logs outcomes only, never numbers, texts or links', async () => {
    const { w, logs } = setup({ items: [item(1)] });
    await w.tick();
    assert.ok(logs.length && !logs.join(' ').match(/92300|zone\.example|Hi!/));
});
