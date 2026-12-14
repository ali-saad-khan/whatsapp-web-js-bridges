'use strict';
// Outbox worker for the registration portal: pulls queued "confirm your registration" messages from the
// portal (it cannot reach this machine, so we ask it), sends them from the linked WhatsApp number, and
// reports back whether each was sent. Deliberately conservative, because this number messages people
// who have not messaged it first: only numbers that are on WhatsApp, paced, capped per hour and per day.

function createOutboxWorker({
    fetchOutbox, ack, hasWhatsApp, send, sleep, now = Date.now, log = () => {},
    perHour = 30, perDay = 150, gapMs = () => 3000 + Math.floor(Math.random() * 5000),
}) {
    const sent = []; // timestamps of messages sent (in memory)
    let busy = false;

    const used = (windowMs) => { const t = now(); return sent.filter((x) => t - x < windowMs).length; };
    const valid = (it) => it && /^[A-Za-z0-9_-]{32,64}$/.test(String(it.id)) && /^\d{7,15}$/.test(String(it.phone)) && typeof it.text === 'string' && it.text.length > 0 && it.text.length <= 1000;

    async function report(id, status) {
        try { await ack(id, status); } catch (e) { log('outbox: could not report result'); }
    }

    async function tick() {
        if (busy) return 'busy';
        busy = true;
        try {
            let items;
            try { items = await fetchOutbox(); } catch (e) { log('outbox: could not reach portal'); return 'unreachable'; }
            if (!Array.isArray(items)) return 'bad_response';
            let handled = 0;
            for (let i = 0; i < items.length; i++) {
                const it = items[i];
                if (!valid(it)) { log('outbox: skipped a malformed item'); continue; }
                handled++;
                if (used(3600e3) >= perHour || used(86400e3) >= perDay) { log('outbox: send cap reached'); await report(it.id, 'failed'); continue; }
                let onWhatsApp = false;
                try { onWhatsApp = await hasWhatsApp(it.phone); } catch (e) { log('outbox: number lookup failed'); }
                if (!onWhatsApp) { log('outbox: number not on WhatsApp'); await report(it.id, 'failed'); continue; }
                try {
                    await send(it.phone, it.text);
                    sent.push(now());
                    log('outbox: sent');
                    await report(it.id, 'sent');
                } catch (e) {
                    log('outbox: send failed');
                    await report(it.id, 'failed');
                }
                if (i < items.length - 1) await sleep(gapMs());
            }
            return handled;
        } finally { busy = false; }
    }

    return { tick, sentCount: () => sent.length };
}

module.exports = { createOutboxWorker };
