#!/usr/bin/env bash
# Hosted Painmelo: prepare the newest game data unattended (run by painmelo-autoupdate.timer).
# The site stays up throughout: setup without --all-revisions never removes data that jobs use.
# Optional settings in /etc/painmelo-autoupdate.env:
#   PAINMELO_NOTIFY_WEBHOOK  Discord webhook URL for messages (none: messages go only to the log)
#   PAINMELO_ALERT_AFTER     seconds a problem must last before you are told (default 86400)
#   PAINMELO_IMAGE, PAINMELO_VOLUME, PAINMELO_SETUP_MEMORY  (defaults: painmelo, painmelo-data, 5g)
set -uo pipefail

IMAGE=${PAINMELO_IMAGE:-painmelo}
VOLUME=${PAINMELO_VOLUME:-painmelo-data}
MEMORY=${PAINMELO_SETUP_MEMORY:-5g}
ALERT_AFTER=${PAINMELO_ALERT_AFTER:-86400}
WEBHOOK=${PAINMELO_NOTIFY_WEBHOOK:-}
STATE_DIR=/var/lib/painmelo-autoupdate
LOG_DIR=/var/log/painmelo-autoupdate
NAME=painmelo-autoupdate
mkdir -p "$STATE_DIR" "$LOG_DIR"
STATE=$STATE_DIR/state.json
[ -s "$STATE" ] || echo '{}' > "$STATE"

exec 9>"$STATE_DIR/lock"
flock -n 9 || { echo "Another auto-update is running."; exit 0; }

notify() {
  echo "NOTIFY: $1"
  [ -n "$WEBHOOK" ] || return 0
  jq -n --arg content "$1" '{content: $content[0:1900]}' |
    curl -fsS -m 30 -H 'Content-Type: application/json' -d @- "$WEBHOOK" > /dev/null ||
    echo "Could not send the notification."
}

state_get() { jq -r "$1 // empty" "$STATE"; }
state_set() { jq "$@" "$STATE" > "$STATE.tmp" && mv "$STATE.tmp" "$STATE"; }

LOG=$LOG_DIR/$(date -u +%Y%m%dT%H%M%SZ).log
docker rm -f "$NAME" > /dev/null 2>&1
docker run --rm --name "$NAME" --memory "$MEMORY" --entrypoint python \
  -v "$VOLUME":/data "$IMAGE" -u autoUpdate.py > "$LOG" 2>&1
CODE=$?
ls -1t "$LOG_DIR"/*.log 2>/dev/null | tail -n +61 | xargs -r rm -f

STATUS=$(docker run --rm --entrypoint cat -v "$VOLUME":/data "$IMAGE" /data/.data/autoupdate-status.json 2>/dev/null)
if [ -z "$STATUS" ] || ! echo "$STATUS" | jq -e . > /dev/null 2>&1; then
  STATUS='{"result":"failed","error":"No status was written; the setup container may have been killed (out of memory?).","unreachable":[],"notes":[],"warnings":0}'
fi
RESULT=$(echo "$STATUS" | jq -r .result)
NOW=$(date +%s)
echo "Exit $CODE, result $RESULT, log $LOG"

if [ "$RESULT" = updated ]; then
  MSG="Painmelo data updated: Excel $(echo "$STATUS" | jq -r '.after.excel.title') / BinOutput $(echo "$STATUS" | jq -r '.after.binoutput.title')."
  WARN=$(echo "$STATUS" | jq -r .warnings)
  [ "$WARN" != 0 ] && MSG="$MSG $WARN setup warning(s); see $LOG on the server."
  notify "$MSG"
fi

# Problems (failures, unreachable sources, a busy setup) are reported only once they have lasted ALERT_AFTER.
if [ "$CODE" = 0 ]; then
  if [ "$(state_get .alerted)" = true ]; then
    notify "Painmelo auto-update is working again."
  fi
  state_set '.problem_since = null | .alerted = false'
else
  SINCE=$(state_get .problem_since)
  [ -n "$SINCE" ] || { SINCE=$NOW; state_set --argjson t "$NOW" '.problem_since = $t'; }
  if [ "$(state_get .alerted)" != true ] && [ $((NOW - SINCE)) -ge "$ALERT_AFTER" ]; then
    DETAIL=$(echo "$STATUS" | jq -r '[.error, (.notes[]?)] | map(select(. != null)) | join(" ")')
    notify "Painmelo auto-update has had a problem for $(( (NOW - SINCE) / 3600 )) hours (latest: $RESULT). $DETAIL The site keeps serving the last good data. Log: $LOG"
    state_set '.alerted = true'
  fi
fi
exit 0
