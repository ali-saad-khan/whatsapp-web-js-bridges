'use strict';
// WhatsApp verification handler for the registration portal.
// A customer sends "VERIFY ABCD-2345" to this number. We read their REAL number from WhatsApp (never
// from the message text), pass code + number to the portal, and reply with the outcome.
// It only ever answers people who wrote "VERIFY <code>" first; every other message is ignored.
const CODE_RE = /^VERIFY\s+([A-Z0-9-]{6,16})\s*$/i;

function createVerifier({ url, token, zoneName = 'the gaming zone', post, resolvePhone, now = Date.now, log = () => {}, maxPer10Min = 6 }) {
    const seen = new Map(); // sender id -> timestamps (in memory only)

    const limited = (id) => {
        const t = now();
        const hits = (seen.get(id) || []).filter((x) => t - x < 10 * 60 * 1000);
        hits.push(t);
        seen.set(id, hits);
        if (seen.size > 5000) for (const [k, v] of seen) if (!v.some((x) => t - x < 10 * 60 * 1000)) seen.delete(k);
        return hits.length > maxPer10Min;
    };

    const say = {
        verified: `✅ Verified! You're registered at ${zoneName}. See you at the tables.`,
        already: `This phone number or email is already registered at ${zoneName}, so nothing new was saved.`,
        invalid: `That code isn't valid or has expired. Please go back to the registration page and start again.`,
        nonumber: `We couldn't read your phone number from WhatsApp. Please ask a member of staff to register you.`,
        error: `Something went wrong on our side. Please wait a minute and tap Send on the same message again.`,
    };

    // One retry for a network error or a 5xx; the portal treats a repeated code from the same number as a success.
    async function callPortal(payload) {
        let last;
        for (let i = 0; i < 2; i++) {
            try {
                const r = await post(url, payload, token);
                if (r.status >= 500) { last = new Error('http ' + r.status); continue; }
                return r;
            } catch (e) { last = e; }
        }
        throw last;
    }

    async function handle(msg) {
        if (!msg || msg.fromMe || msg.isGroup) return 'ignored';
        const m = CODE_RE.exec(String(msg.body || '').trim());
        if (!m) return 'ignored';
        if (limited(msg.from)) { log('verify: rate limited'); return 'limited'; }

        let phone = null;
        try { phone = await resolvePhone(msg.from); } catch (e) { log('verify: number lookup failed'); }
        if (!phone || !/^\d{7,15}$/.test(phone)) { await msg.reply(say.nonumber); return 'nonumber'; }

        let outcome;
        try {
            const r = await callPortal({ code: m[1].toUpperCase(), phone });
            const status = r.json && r.json.status;
            if (r.status === 200 && status === 'verified') outcome = 'verified';
            else if (r.status === 200 && status === 'already_registered') outcome = 'already';
            else if (r.status === 200 && status === 'invalid') outcome = 'invalid';
            else outcome = 'error';
        } catch (e) { outcome = 'error'; }
        log('verify: ' + outcome); // outcome only: no code, no number
        await msg.reply(say[outcome]);
        return outcome;
    }

    return { handle, CODE_RE };
}

// Real network call used in production (Node 18+ global fetch).
async function httpPost(url, payload, token) {
    const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-bridge-token': token },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10000),
    });
    let json = null;
    try { json = await res.json(); } catch { /* not JSON */ }
    return { status: res.status, json };
}

module.exports = { createVerifier, httpPost, CODE_RE };
