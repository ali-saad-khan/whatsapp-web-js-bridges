# whatsapp-web-js-bridges

Two small, local-only HTTP bridges around [whatsapp-web.js](https://github.com/wwebjs/whatsapp-web.js) 1.34.x, plus the patches and operations notes that made them reliable on a small VPS.

- **`outreach-bridge/`**: sends one message at a time and collects replies. It sends nothing on its own; the application that owns it decides pacing, limits and the kill switch.
- **`poll-bridge/`**: posts scheduled polls to a chat or group, **anonymous** (voter names hidden) and **time-limited** (closing at a set time), once per day per poll even if the job is retried.

Both listen on `127.0.0.1` only, require a shared token on every request, and never log message text or phone numbers.

They were built for a personal outreach tool and a daily group check-in. The code is shared because the problems were not documented anywhere I could find.

## What is in here that you will not find in the library

| Problem | What the code does |
|---|---|
| `client.sendMessage()` returns `undefined` even when the message went out (WhatsApp now answers with `@lid` privacy ids) | Send through `window.WWebJS.sendMessage` inside the page, address the chat by plain number (`<digits>@c.us`), and read the outcome from the chat's own message list |
| No way to make a poll anonymous | `patch-wwebjs.js` adds `pollHideVoterNames` to the poll the library builds (option `hideVoterNames: true`; group chats only) |
| No way to close a poll automatically | The same patch adds `pollEndTime` (epoch milliseconds). WhatsApp Web already builds the poll proto with `endTime` and receivers drop votes cast after it. The bridge accepts `endsAt: "HH:MM"` (next occurrence in `POLL_TZ`) or `endsInMinutes` |
| `client.getChats()` fails on current WhatsApp Web builds | Read groups straight from the page's chat store |
| Chrome page goes stale ("detached Frame", "Target closed") | The bridge exits so systemd restarts it with a fresh browser |
| A retried scheduled job posts the poll twice | Idempotency key per target and question, per day |
| Server updates kill the session | See [Operations](#operations) |

The two patches are also proposed upstream: [`hideVoterNames` (#202001)](https://github.com/wwebjs/whatsapp-web.js/pull/202001) and [`endTime` (#202010)](https://github.com/wwebjs/whatsapp-web.js/pull/202010). Both were still open when this was written. If they merge, delete `patch-wwebjs.js`.

## Quick start (poll bridge)

```bash
cd poll-bridge
cp .env.example .env            # set POLL_BRIDGE_TOKEN (32+ random characters) and POLL_TZ
npm install                     # the postinstall step applies patch-wwebjs.js
node index.js                   # first run prints state: waiting for link
curl -s -H "x-bridge-token: $TOKEN" localhost:3200/status
curl -s -H "x-bridge-token: $TOKEN" "localhost:3200/qr.png?t=$TOKEN" -o qr.png   # scan: WhatsApp > Linked devices
```

`GET /groups` lists the exact group names you can target. Then post a poll:

```bash
curl -s -H "x-bridge-token: $TOKEN" -H 'content-type: application/json' localhost:3200/poll -d '{
  "to": "group:Team check-in",
  "question": "How did today go?",
  "options": ["Great", "Okay", "Rough"],
  "anonymous": true,
  "endsAt": "05:00"
}'
```

The response includes `anonymous` and `endsAt` as read back from the sent message, so you can confirm the poll really carries both settings.

For a daily schedule, copy `polls.example.json` to `polls.json` and install the units in `poll-bridge/systemd/`. `poll-send.sh` retries each poll every 30 seconds for up to two hours, so a late re-link still posts the day's polls, and the idempotency key prevents a duplicate.

**After every `npm install` or upgrade, re-run `node patch-wwebjs.js`.** It is idempotent and exits non-zero if the library changed and the patch target is gone.

## Operations

Lessons from running this unattended:

1. **Do not let the OS restart the bridge.** On Ubuntu, `unattended-upgrades` plus `needrestart` restarts services after package updates. With a short stop timeout systemd then sends SIGKILL to Chrome, and a half-written profile can force a full re-link. Set `$nrconf{restart} = 'l';` (see `systemd/50-no-auto-restart.conf`) and `TimeoutStopSec=90`.
2. **Linked devices are limited (four).** Every re-link by QR adds a device entry and the old ones stay until WhatsApp expires them. Remove dead entries on the phone; do not link the same number to more bridges than you need.
3. **Make the first send retriable.** After an idle period the first send can fail with "detached Frame". The bridge restarts itself; retry once.
4. **Keep a retry window, not just a retry.** A scheduled job that retries for two hours survives a session that needs a human to re-scan.

## Responsible use

whatsapp-web.js is an unofficial library and automating a personal account can get the number restricted. Message only people who would expect to hear from you, keep volume low and paced, honour opt-outs, and follow the rules of the country you are messaging. Nothing here is designed for bulk or unsolicited messaging.

## Security notes

- Binds to `127.0.0.1`; put it behind SSH or a reverse proxy with its own auth if you need remote access.
- The token is compared on every request. Use a long random value and keep `.env` and `.session/` out of version control (both are in `.gitignore`).
- The linked session is equivalent to being logged in to your WhatsApp. Protect the directory like a credential.

## License

MIT. See [LICENSE](LICENSE).

## Registration-portal codes (poll-bridge, optional)

`poll-bridge` can also deliver one-time codes for a registration portal. Set `VERIFY_URL` (the portal's address), `VERIFY_TOKEN` (a shared secret of at least 32 characters) and `VERIFY_OUTBOX=1`. Every few seconds the bridge asks the portal (`GET /api/whatsapp/outbox`) for queued messages, checks each number is on WhatsApp, sends the message, and reports `sent` or `failed` (`POST /api/whatsapp/ack`). It pulls because the portal cannot reach this machine. `outbox.js` is deliberately conservative: only numbers on WhatsApp, 3 to 8 seconds between messages, at most 30 per hour and 150 per day, and logs never contain numbers or message text. Tests: `node --test outbox.test.js`.

This sends messages to people who have not messaged the number first, with an unofficial library: use a dedicated number and see the portal's README for the risks and the official-API alternative.
