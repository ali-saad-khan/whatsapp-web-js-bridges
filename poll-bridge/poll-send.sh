#!/usr/bin/env bash
# Called by wwebjs-poll.timer. Posts every poll in polls.json (a JSON array) in order, a few seconds apart.
# Each poll retries for up to ~2 hours (every 30 s) in case the bridge is still starting or has to be re-linked; the bridge itself refuses a second copy of the same poll the same day,
# so a retry or a second run never double-posts. POLL_FILE overrides the file (used for tests against a test group).
set -u
cd "$(dirname "$0")"
FILE="${POLL_FILE:-polls.json}"
[ -f "$FILE" ] || FILE=poll.json
TOKEN=$(grep '^POLL_BRIDGE_TOKEN=' .env | cut -d= -f2- | tr -d '"')
# A single object (the old poll.json format) is treated as a list of one.
COUNT=$(jq 'if type=="array" then length else 1 end' "$FILE")
fail=0
for idx in $(seq 0 $((COUNT - 1))); do
    jq -c "if type==\"array\" then .[$idx] else . end" "$FILE" > .poll-one.json
    ok=0
    for i in $(seq 1 240); do
        out=$(curl -s -m 60 -o /dev/stderr -w '%{http_code}' -H "x-bridge-token: $TOKEN" -H 'content-type: application/json' --data @.poll-one.json http://127.0.0.1:3200/poll 2>>poll-send.log)
        echo "$(date -u +%FT%TZ) poll $((idx + 1))/$COUNT attempt $i http $out" >> poll-send.log
        [ "$out" = "200" ] && { ok=1; break; }
        sleep 30
    done
    [ $ok -eq 1 ] || fail=1
    [ $idx -lt $((COUNT - 1)) ] && sleep 10
done
rm -f .poll-one.json
exit $fail
