'use strict';
// Poll bridge: one linked WhatsApp session that can post a poll to a chat or group. 127.0.0.1 only, token required.
//  GET  /status            -> { state, number, code }   (code = pairing code while linking)
//  GET  /groups            -> { groups: [names] }        (read-only, to confirm the exact group name)
//  POST /poll {to, question, options, multi, anonymous, force} -> posts the poll once per day per target and question
//        to = digits ("15551234567") for a personal chat, or "group:<exact group name>"
const fs = require('fs');
const path = require('path');
const http = require('http');
require('dotenv').config({ path: path.join(__dirname, '.env'), quiet: true });
const { Client, LocalAuth } = require('whatsapp-web.js');
const QRCode = require('qrcode');

const TOKEN = process.env.POLL_BRIDGE_TOKEN || '';
const PORT = parseInt(process.env.POLL_BRIDGE_PORT || '3200', 10);
const PAIR_PHONE = (process.env.PAIR_PHONE || '').replace(/\D+/g, '');
const TZ = process.env.POLL_TZ || 'UTC';
const SENT_FILE = path.join(__dirname, 'sent.json');
if (TOKEN.length < 32) { console.error('POLL_BRIDGE_TOKEN missing or too short'); process.exit(1); }

let state = 'starting', me = null, code = null, qrText = null;
const opts = {
    authStrategy: new LocalAuth({ dataPath: path.join(__dirname, '.session') }),
    puppeteer: {
        executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-extensions', '--disable-background-networking', '--mute-audio'],
    },
};
if (PAIR_PHONE) opts.pairWithPhoneNumber = { phoneNumber: PAIR_PHONE, showNotification: true, intervalMs: parseInt(process.env.PAIR_INTERVAL_MS || "540000", 10) };
const client = new Client(opts);
client.on('code', (c) => { code = c; state = 'pairing'; console.log('state: pairing code issued'); });
client.on('qr', (q) => { qrText = q; state = 'qr'; console.log('state: waiting for link (set PAIR_PHONE to use a pairing code)'); });
client.on('authenticated', () => { code = null; qrText = null; console.log('state: authenticated'); });
client.on('ready', () => { state = 'ready'; code = null; qrText = null; me = client.info?.wid?.user || null; console.log('state: ready'); });
client.on('disconnected', (why) => { state = 'disconnected'; console.log('state: disconnected (' + why + ')'); });

const today = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ });
const crypto = require('crypto');
// One post per day per poll: keyed by target and question, so several different polls can go to the same group.
const pollKey = (to, question) => to + '|' + crypto.createHash('sha1').update(String(question).trim()).digest('hex').slice(0, 10);
const readSent = () => { try { return JSON.parse(fs.readFileSync(SENT_FILE, 'utf8')); } catch { return {}; } };

// Read straight from WhatsApp Web's chat store: client.getChats() fails on current WhatsApp Web builds.
async function listGroups() {
    return client.pupPage.evaluate(() => window.require('WAWebCollections').Chat.getModelsArray()
        .filter((c) => c.id && c.id.server === 'g.us')
        .map((c) => ({ id: c.id._serialized, name: String(c.formattedTitle || c.name || '') })));
}

async function resolveTarget(to) {
    if (/^\d{10,15}$/.test(to)) {
        const id = await client.getNumberId(to);
        return id ? to + '@c.us' : null;
    }
    const m = /^group:(.+)$/.exec(to);
    if (!m) return null;
    const want = m[1].trim().toLowerCase();
    const hit = (await listGroups()).find((g) => g.name.trim().toLowerCase() === want);
    return hit ? hit.id : null;
}

let sending = Promise.resolve();
// endsAt: "HH:MM" local time (TZ) of the next occurrence, or endsInMinutes: N. Returns epoch milliseconds, or undefined for a poll that never ends.
function pollEndTime({ endsAt, endsInMinutes }) {
    if (Number.isFinite(endsInMinutes) && endsInMinutes > 0) return Date.now() + endsInMinutes * 60000;
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(endsAt || ''));
    if (!m) return undefined;
    const [h, min] = [parseInt(m[1], 10), parseInt(m[2], 10)];
    if (h > 23 || min > 59) return undefined;
    // Walk forward minute-by-minute is wasteful; instead test the next 48 candidate hours around now using the zone's wall clock.
    const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
    for (let t = Math.ceil((Date.now() + 60000) / 60000) * 60000, n = 0; n < 2880; t += 60000, n++) {
        if (fmt.format(new Date(t)) === String(h).padStart(2, '0') + ':' + String(min).padStart(2, '0')) return t;
    }
    return undefined;
}
function postPoll({ to, question, options, multi, anonymous, force, endsAt, endsInMinutes }) {
    const job = sending.then(async () => {
        if (state !== 'ready') return { code: 503, body: { error: 'not_connected', state } };
        const sent = readSent();
        const key = pollKey(to, question);
        if (!force && sent[key] === today()) return { code: 200, body: { ok: true, skipped: 'already_sent_today' } };
        const target = await resolveTarget(to);
        if (!target) return { code: 404, body: { error: 'target_not_found' } };
        const since = Math.floor(Date.now() / 1000) - 5;
        const poll = { pollName: question.trim(), pollOptions: options.map((o, i) => ({ name: o.trim(), localId: i })), options: { allowMultipleAnswers: !!multi, hideVoterNames: anonymous === true, endTime: pollEndTime({ endsAt, endsInMinutes }) } };
        const r = await client.pupPage.evaluate(async (tid, p, from) => {
            try {
                const chat = await window.WWebJS.getChat(tid, { getAsModel: false });
                if (!chat) return { ok: false, why: 'no_chat' };
                await window.WWebJS.sendMessage(chat, '', { poll: p, waitUntilMsgSent: true });
                const all = chat.msgs.getModelsArray ? chat.msgs.getModelsArray() : [];
                const hit = all.slice().reverse().find((m) => m.id && m.id.fromMe && m.type === 'poll_creation' && m.t >= from);
                return hit ? { ok: true, ack: hit.ack, hidden: hit.pollHideVoterNames === true, endTime: hit.pollEndTime || null } : { ok: false, why: 'not_in_chat' };
            } catch (e) { return { ok: false, why: 'error: ' + String(e && e.message).slice(0, 120) }; }
        }, target, poll, since);
        console.log('poll: ' + (r.ok ? 'delivered to chat (ack ' + r.ack + ', hide voter names ' + r.hidden + ', ends ' + (r.endTime ? new Date(r.endTime).toISOString() : 'never') + ')' : 'not sent (' + r.why + ')'));
        if (!r.ok) return { code: 502, body: { error: 'not_delivered', why: r.why } };
        sent[key] = today(); fs.writeFileSync(SENT_FILE, JSON.stringify(sent));
        return { code: 200, body: { ok: true, anonymous: r.hidden, endsAt: r.endTime ? new Date(r.endTime).toISOString() : null } };
    });
    sending = job.catch(() => {});
    return job;
}

const reply = (res, c, b) => { res.writeHead(c, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(b)); };

http.createServer(async (req, res) => {
    const qs = new URL(req.url, 'http://x');
    if (req.headers['x-bridge-token'] !== TOKEN && qs.searchParams.get('t') !== TOKEN) return reply(res, 401, { error: 'unauthorized' });
    req.url = qs.pathname;
    if (req.method === 'GET' && req.url === '/qr.png') {
        if (!qrText) return reply(res, 404, { error: 'no_qr' });
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
        return res.end(await QRCode.toBuffer(qrText, { width: 360, margin: 2 }));
    }
    if (req.method === 'GET' && req.url === '/qr') {
        res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
        return res.end('<!doctype html><title>Link WhatsApp</title><body style="font-family:sans-serif;text-align:center"><h3>Scan with WhatsApp: Linked devices, Link a device</h3><img id=q width=360 height=360><p id=s></p><script>const t=new URLSearchParams(location.search).get("t");async function f(){try{const r=await fetch("/status?t="+t);const j=await r.json();document.getElementById("s").textContent="state: "+j.state;if(j.state==="qr")document.getElementById("q").src="/qr.png?t="+t+"&x="+Date.now();else document.getElementById("q").removeAttribute("src")}catch(e){}}f();setInterval(f,4000)</script>');
    }
    try {
        if (req.method === 'GET' && req.url === '/status') return reply(res, 200, { state, number: me, code, hasQr: !!qrText });
        if (req.method === 'GET' && req.url === '/groups') {
            if (state !== 'ready') return reply(res, 503, { error: 'not_connected', state });
            return reply(res, 200, { groups: (await listGroups()).map((g) => g.name) });
        }
        if (req.method === 'POST' && req.url === '/poll') {
            let raw = '';
            for await (const c of req) { raw += c; if (raw.length > 20000) return reply(res, 413, { error: 'too_large' }); }
            const b = JSON.parse(raw || '{}');
            if (typeof b.to !== 'string' || typeof b.question !== 'string' || !b.question.trim() || !Array.isArray(b.options) || b.options.length < 2 || b.options.length > 12 || b.options.some((o) => typeof o !== 'string' || !o.trim())) return reply(res, 422, { error: 'invalid' });
            const out = await postPoll(b);
            return reply(res, out.code, out.body);
        }
        return reply(res, 404, { error: 'not_found' });
    } catch (e) {
        const why = String(e && e.message).slice(0, 200);
        console.log('request failed: ' + why);
        reply(res, 500, { error: 'failed' });
        if (/detached Frame|Target closed|Session closed|Execution context was destroyed/i.test(why)) setTimeout(() => process.exit(1), 500);
    }
}).listen(PORT, '127.0.0.1', () => console.log('poll bridge listening on 127.0.0.1:' + PORT));

// Registration-portal verification (optional): enabled only when VERIFY_URL and VERIFY_TOKEN are set.
// A customer sends "VERIFY <code>"; we read their real number from WhatsApp and pass it to the portal.
const VERIFY_URL = process.env.VERIFY_URL || '';
const VERIFY_TOKEN = process.env.VERIFY_TOKEN || '';
if (VERIFY_URL && VERIFY_TOKEN.length >= 32) {
    const { createVerifier, httpPost } = require('./verify');
    const verifier = createVerifier({
        url: VERIFY_URL, token: VERIFY_TOKEN, zoneName: process.env.VERIFY_ZONE_NAME || 'the gaming zone', post: httpPost, log: (s) => console.log(s),
        resolvePhone: async (id) => {
            if (String(id).endsWith('@c.us')) return String(id).split('@')[0];
            const r = await client.getContactLidAndPhone([id]); // WhatsApp hides numbers behind "@lid" ids
            const x = Array.isArray(r) ? r[0] : r;
            return x && x.pn ? String(x.pn).split('@')[0] : null;
        },
    });
    client.on('message', (m) => {
        verifier.handle({
            from: m.from, body: m.body, fromMe: m.fromMe,
            isGroup: String(m.from).endsWith('@g.us') || m.from === 'status@broadcast',
            reply: (t) => client.sendMessage(m.from, t),
        }).catch(() => console.log('verify: handler error'));
    });
    console.log('verification handler enabled');
}
// Registration-portal outbox (optional): VERIFY_OUTBOX=1 (needs VERIFY_URL and VERIFY_TOKEN).
// Pulls queued "confirm your registration" messages from the portal and sends them from this number.
if (process.env.VERIFY_OUTBOX === '1' && VERIFY_URL && VERIFY_TOKEN.length >= 32) {
    const { createOutboxWorker } = require('./outbox');
    const base = new URL(VERIFY_URL).origin;
    const auth = { 'x-bridge-token': VERIFY_TOKEN };
    const worker = createOutboxWorker({
        fetchOutbox: async () => {
            const r = await fetch(base + '/api/whatsapp/outbox', { headers: auth, signal: AbortSignal.timeout(10000) });
            if (!r.ok) throw new Error('http ' + r.status);
            return (await r.json()).items;
        },
        ack: async (id, status) => {
            const r = await fetch(base + '/api/whatsapp/ack', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ id, status }), signal: AbortSignal.timeout(10000) });
            if (!r.ok) throw new Error('http ' + r.status);
        },
        hasWhatsApp: async (phone) => !!(await client.getNumberId(phone)),
        send: (phone, text) => client.sendMessage(phone + '@c.us', text, { linkPreview: false }), // no preview: nothing fetches the link early
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        log: (s) => console.log(s),
    });
    setInterval(() => { if (state === 'ready') worker.tick().catch(() => console.log('outbox: round failed')); }, parseInt(process.env.VERIFY_OUTBOX_MS || '5000', 10));
    console.log('verification outbox enabled');
}
client.initialize().catch((e) => { console.log('initialize failed: ' + String(e && e.message).slice(0, 200)); process.exit(1); });
