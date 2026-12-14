'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createVerifier } = require('./verify');

function setup(over = {}) {
    const calls = [], replies = [];
    const v = createVerifier({
        url: 'https://portal.example/api/whatsapp/verify', token: 't'.repeat(40), zoneName: 'Zone X',
        post: async (url, payload, token) => { calls.push({ url, payload, token }); return over.post ? over.post(calls.length) : { status: 200, json: { status: 'verified' } }; },
        resolvePhone: over.resolvePhone || (async () => '923001234567'),
        ...over.opts,
    });
    const msg = (body, extra = {}) => ({ from: '111@lid', body, fromMe: false, isGroup: false, reply: async (t) => replies.push(t), ...extra });
    return { v, calls, replies, msg };
}

test('verifies "VERIFY code" using the resolved number, not anything typed', async () => {
    const { v, calls, replies, msg } = setup();
    assert.strictEqual(await v.handle(msg('verify abcd-2345')), 'verified');
    assert.deepStrictEqual(calls[0].payload, { code: 'ABCD-2345', phone: '923001234567' });
    assert.strictEqual(calls[0].token, 't'.repeat(40));
    assert.match(replies[0], /Verified/);
});

test('ignores ordinary messages, groups, own messages; never replies to them', async () => {
    const { v, calls, replies, msg } = setup();
    for (const m of [msg('hello'), msg('VERIFY'), msg('please VERIFY ABCD-2345'), msg('VERIFY ABCD-2345', { isGroup: true }), msg('VERIFY ABCD-2345', { fromMe: true }), msg('VERIFY ABCD-2345 extra')])
        assert.strictEqual(await v.handle(m), 'ignored');
    assert.strictEqual(calls.length + replies.length, 0);
});

test('reports already registered and invalid codes', async () => {
    let r = setup({ post: async () => ({ status: 200, json: { status: 'already_registered' } }) });
    assert.strictEqual(await r.v.handle(r.msg('VERIFY ABCD-2345')), 'already');
    r = setup({ post: async () => ({ status: 200, json: { status: 'invalid' } }) });
    assert.strictEqual(await r.v.handle(r.msg('VERIFY ABCD-2345')), 'invalid');
    assert.match(r.replies[0], /isn't valid or has expired/);
});

test('does not call the portal when the number cannot be resolved', async () => {
    for (const resolvePhone of [async () => null, async () => { throw new Error('x'); }, async () => '12']) {
        const { v, calls, replies, msg } = setup({ resolvePhone });
        assert.strictEqual(await v.handle(msg('VERIFY ABCD-2345')), 'nonumber');
        assert.strictEqual(calls.length, 0);
        assert.match(replies[0], /couldn't read your phone number/);
    }
});

test('retries once on a server error or network failure, then tells the customer to retry', async () => {
    let r = setup({ post: (n) => (n === 1 ? { status: 502, json: null } : { status: 200, json: { status: 'verified' } }) });
    assert.strictEqual(await r.v.handle(r.msg('VERIFY ABCD-2345')), 'verified');
    assert.strictEqual(r.calls.length, 2);
    r = setup({ post: async () => { throw new Error('down'); } });
    assert.strictEqual(await r.v.handle(r.msg('VERIFY ABCD-2345')), 'error');
    assert.strictEqual(r.calls.length, 2);
    assert.match(r.replies[0], /Something went wrong/);
});

test('a 401/400 from the portal is an error reply, not a retry loop', async () => {
    const r = setup({ post: async () => ({ status: 401, json: { error: 'unauthorized' } }) });
    assert.strictEqual(await r.v.handle(r.msg('VERIFY ABCD-2345')), 'error');
    assert.strictEqual(r.calls.length, 1);
});

test('rate limits one sender after 6 attempts in 10 minutes', async () => {
    let t = 0;
    const r = setup({ opts: { now: () => t } });
    for (let i = 0; i < 6; i++) assert.strictEqual(await r.v.handle(r.msg('VERIFY ABCD-2345')), 'verified');
    assert.strictEqual(await r.v.handle(r.msg('VERIFY ABCD-2345')), 'limited');
    assert.strictEqual(r.replies.length, 6); // no reply when limited: nothing to amplify
    t += 11 * 60 * 1000;
    assert.strictEqual(await r.v.handle(r.msg('VERIFY ABCD-2345')), 'verified');
});

test('logs outcomes only, never the code or the number', async () => {
    const logs = [];
    const r = setup({ opts: { log: (s) => logs.push(s) } });
    await r.v.handle(r.msg('VERIFY ABCD-2345'));
    assert.ok(logs.length && !logs.join(' ').match(/ABCD|9230012/));
});
