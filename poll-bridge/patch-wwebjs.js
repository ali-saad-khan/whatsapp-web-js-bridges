'use strict';
// whatsapp-web.js 1.34.x cannot create anonymous polls. WhatsApp Web's own poll message carries `pollHideVoterNames`;
// this adds it to the poll the library builds (poll option `hideVoterNames: true`). Idempotent; re-run after every npm install.
const fs = require('fs');
const f = require('path').join(__dirname, 'node_modules/whatsapp-web.js/src/util/Injected/Utils.js');
let s = fs.readFileSync(f, 'utf8');
const needle = 'pollSelectableOptionsCount: allowMultipleAnswers ? 0 : 1,';
if (!s.includes(needle)) { console.error('patch target not found: whatsapp-web.js changed'); process.exit(1); }
let changed = false;
if (!s.includes('pollHideVoterNames')) {
    s = s.replace(needle, needle + '\n                pollHideVoterNames: options.poll.options.hideVoterNames === true ? true : undefined,');
    changed = true;
}
// Poll end time: WhatsApp Web builds the poll proto with `endTime: msg.pollEndTime` (milliseconds since epoch) and drops votes cast after it.
if (!s.includes('pollEndTime')) {
    s = s.replace('pollHideVoterNames: options.poll.options.hideVoterNames === true ? true : undefined,', 'pollHideVoterNames: options.poll.options.hideVoterNames === true ? true : undefined,\n                pollEndTime: Number.isFinite(options.poll.options.endTime) ? options.poll.options.endTime : undefined,');
    changed = true;
}
if (!changed) { console.log('already patched'); process.exit(0); }
fs.writeFileSync(f, s);
console.log('patched');
