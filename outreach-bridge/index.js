'use strict';
// Local-only bridge between your application and your WhatsApp Web session.
//  - Listens on 127.0.0.1 only and requires the shared token in every request.
//  - Sends ONE message at a time and only when your application asks (it decides pacing, limits and the kill switch).
//  - Buffers incoming text messages in memory; your application collects them (GET /inbox, then POST /ack), keeps only replies from people it
//    messaged and drops everything else. Nothing is pushed anywhere.
//  - Never logs message text or phone numbers.
const path = require('path');
const http = require('http');
const QRCode = require('qrcode');
require('dotenv').config({ path: path.join(__dirname, '.env'), quiet: true });
const { Client, LocalAuth } = require('whatsapp-web.js');

const TOKEN = process.env.WHATSAPP_BRIDGE_TOKEN || '';
const PORT = parseInt(process.env.WHATSAPP_BRIDGE_PORT || '3100', 10);
if (TOKEN.length < 32) {
    console.error('WHATSAPP_BRIDGE_TOKEN is missing or too short (min 32 chars). Set it in .env.');
    process.exit(1);
}

let state = 'starting'; // starting | qr | ready | disconnected
let qr = null;
let me = null;

const client = new Client({
    authStrategy: new LocalAuth({ dataPath: path.join(__dirname, '.session') }),
    puppeteer: {
        executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    },
});

client.on('qr', (code) => { qr = code; state = 'qr'; console.log('state: waiting for QR scan'); });
client.on('authenticated', () => { qr = null; console.log('state: authenticated'); });
client.on('ready', () => { state = 'ready'; qr = null; me = client.info?.wid?.user || null; console.log('state: ready'); });
client.on('auth_failure', () => { state = 'disconnected'; console.log('state: auth failure'); });
client.on('disconnected', (why) => { state = 'disconnected'; console.log('state: disconnected (' + why + ')'); });

const inbox = []; // { phone, text, id, at }, newest last, capped

client.on('message', async (msg) => {
    try {
        if (msg.fromMe || msg.isStatus || msg.from.endsWith('@g.us') || msg.from === 'status@broadcast') return;
        if (msg.type !== 'chat' || !msg.body) { console.log('incoming ' + msg.type + ' message ignored (text only)'); return; } // text only
        let phone = msg.from.endsWith('@c.us') ? msg.from.split('@')[0] : null;
        if (!phone) { // privacy ids (@lid): the contact's .number is unreliable here, the lid-to-phone map is not
            try { const r = await client.getContactLidAndPhone([msg.from]); phone = r && r[0] && r[0].pn ? String(r[0].pn).split('@')[0] : null; } catch { /* fall through */ }
        }
        if (!phone) phone = (await msg.getContact())?.number || null;
        if (!phone) { console.log('incoming message ignored: sender number could not be resolved'); return; }
        inbox.push({ phone: String(phone).replace(/\D+/g, ''), text: msg.body, id: msg.id._serialized, at: msg.timestamp });
        if (inbox.length > 500) inbox.shift();
    } catch { /* never crash on one message */ }
});

let sending = Promise.resolve();
function send(phone, text) {
    const job = sending.then(async () => {
        if (state !== 'ready') return { code: 503, body: { error: 'not_connected', state } };
        const id = await client.getNumberId(phone);
        if (!id) return { code: 404, body: { error: 'not_on_whatsapp' } };
        // WhatsApp now answers with a privacy id (@lid) that has no chat yet; the plain number address lets WhatsApp open the chat.
        // client.sendMessage() reports "nothing" even when the message went out (it looks the message up by a key that no longer matches),
        // so send through the page helper and read the outcome from the chat itself.
        const since = Math.floor(Date.now() / 1000) - 5;
        const r = await client.pupPage.evaluate(async (target, body, from) => {
            try {
                const chat = await window.WWebJS.getChat(target, { getAsModel: false });
                if (!chat) return { ok: false, why: 'no_chat' };
                await window.WWebJS.sendMessage(chat, body, { waitUntilMsgSent: true });
                const all = chat.msgs.getModelsArray ? chat.msgs.getModelsArray() : [];
                const hit = all.slice().reverse().find((m) => m.id && m.id.fromMe && m.body === body && m.t >= from);

                return hit ? { ok: true, id: hit.id._serialized, ack: hit.ack } : { ok: false, why: 'not_in_chat' };
            } catch (e) {
                return { ok: false, why: 'error: ' + String(e && e.message).slice(0, 120) };
            }
        }, phone + '@c.us', text, since);
        console.log('send: ' + (r.ok ? 'delivered to chat (ack ' + r.ack + ')' : 'not sent (' + r.why + ')'));
        return r.ok ? { code: 200, body: { ok: true, id: r.id } } : { code: 502, body: { error: 'not_delivered' } };
    });
    sending = job.catch(() => {});
    return job;
}

function reply(res, code, body, type = 'application/json') {
    res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

http.createServer(async (req, res) => {
    if (req.headers['x-bridge-token'] !== TOKEN) return reply(res, 401, { error: 'unauthorized' });
    try {
        if (req.method === 'GET' && req.url === '/status') return reply(res, 200, { state, number: me, hasQr: !!qr });
        if (req.method === 'GET' && req.url === '/qr.png') {
            if (!qr) return reply(res, 404, { error: 'no_qr' });
            return reply(res, 200, await QRCode.toBuffer(qr, { width: 320, margin: 2 }), 'image/png');
        }
        const m = req.method === 'GET' && req.url.match(/^\/chat\/(\d{10,15})$/);
        if (m) { // read-only: the last few messages of ONE chat the owner asked about (to find replies the app did not capture)
            const out = await client.pupPage.evaluate(async (target) => {
                const chat = await window.WWebJS.getChat(target, { getAsModel: false });
                if (!chat) return null;
                const all = chat.msgs.getModelsArray ? chat.msgs.getModelsArray() : [];
                return all.slice(-8).map((x) => ({ fromMe: !!(x.id && x.id.fromMe), type: x.type, at: x.t, from: String(x.from && x.from._serialized || x.from).split('@')[1] || null, fromId: String(x.from && x.from._serialized || x.from), text: x.type === 'chat' ? x.body : null }));
            }, m[1] + '@c.us');
            if (!out) return reply(res, 404, { error: 'no_chat' });
            out.forEach((x) => delete x.fromId);
            return reply(res, 200, { messages: out });
        }
        if (req.method === 'GET' && req.url === '/inbox') return reply(res, 200, { messages: inbox.slice(0, 100) });
        if (req.method === 'POST' && req.url === '/ack') {
            let raw = '';
            for await (const c of req) { raw += c; if (raw.length > 20000) return reply(res, 413, { error: 'too_large' }); }
            const ids = new Set(JSON.parse(raw || '{}').ids || []);
            for (let i = inbox.length - 1; i >= 0; i--) if (ids.has(inbox[i].id)) inbox.splice(i, 1);
            return reply(res, 200, { ok: true });
        }
        if (req.method === 'POST' && req.url === '/send') {
            let raw = '';
            for await (const c of req) { raw += c; if (raw.length > 10000) return reply(res, 413, { error: 'too_large' }); }
            const { phone, text } = JSON.parse(raw || '{}');
            if (!/^\d{10,15}$/.test(phone || '') || typeof text !== 'string' || !text.trim() || text.length > 1500) return reply(res, 422, { error: 'invalid' });
            const out = await send(phone, text);
            return reply(res, out.code, out.body);
        }
        if (req.method === 'POST' && req.url === '/logout') {
            await client.logout().catch(() => {});
            state = 'disconnected';
            return reply(res, 200, { ok: true });
        }
        return reply(res, 404, { error: 'not_found' });
    } catch (e) {
        const why = String(e && e.message).slice(0, 200);
        console.log('request failed: ' + why); // reason only: never the message text or the number
        reply(res, 500, { error: 'failed' });
        // The browser page goes stale after long idle spells ("detached Frame"). Exit so systemd starts a fresh one (the linked session is kept).
        if (/detached Frame|Target closed|Session closed|Execution context was destroyed/i.test(why)) setTimeout(() => process.exit(1), 500);
        return;
    }
}).listen(PORT, '127.0.0.1', () => console.log('bridge listening on 127.0.0.1:' + PORT));

client.initialize().catch((e) => { console.error('could not start the browser: ' + e.message); process.exit(1); });
process.on('SIGTERM', async () => { await client.destroy().catch(() => {}); process.exit(0); });
