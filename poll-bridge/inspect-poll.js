'use strict';
// One-off, read-only: finds where WhatsApp Web builds a poll message and any anonymous/visibility setting. Sends nothing.
const path = require('path');
const fs = require('fs');
const { Client, LocalAuth } = require('whatsapp-web.js');
const client = new Client({
    authStrategy: new LocalAuth({ dataPath: path.join(__dirname, '.session') }),
    puppeteer: { executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--mute-audio'] },
});
client.on('ready', async () => {
    try {
        const out = await client.pupPage.evaluate(() => {
            const m = window.require('__debug').modulesMap;
            const hits = [];
            for (const k of Object.keys(m)) {
                let src = '';
                try { src = String(m[k].factory || m[k].exports || ''); } catch { continue; }
                if (/pollSelectableOptionsCount|pollContentType|anonymous.{0,20}poll|poll.{0,30}anonym|pollVoteVisibility|hideVoter|isAnonymous/i.test(src)) {
                    const idx = src.search(/pollSelectableOptionsCount|pollContentType|anonymous|pollVoteVisibility|hideVoter|isAnonymous/i);
                    hits.push({ module: k, len: src.length, snippet: src.slice(Math.max(0, idx - 400), idx + 700) });
                }
            }
            return { total: Object.keys(m).length, hits: hits.slice(0, 12) };
        });
        fs.writeFileSync(path.join(__dirname, 'inspect-out.json'), JSON.stringify(out, null, 1));
        console.log('done, hits=' + out.hits.length);
    } catch (e) { console.log('error: ' + String(e && e.message).slice(0, 200)); }
    await client.destroy().catch(() => {});
    process.exit(0);
});
client.initialize().catch((e) => { console.log('init failed ' + String(e && e.message).slice(0, 200)); process.exit(1); });
