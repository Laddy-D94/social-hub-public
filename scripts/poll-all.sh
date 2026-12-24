#!/usr/bin/env bash
# Polls only. Never sends. Run by social-hub-poll.timer.
set -u
cd "$HOME/Projects/social-hub"
export PATH="$HOME/.local/opt/node-v22.21.0-linux-x64/bin:$PATH" GMESSAGES_HEADLESS=1
summ() { python3 -c 'import sys,json
t=sys.stdin.read()
for line in t.splitlines():
  if line.startswith("gmessages: "): print(line)
try:
  j=json.loads(t[t.index("{"):t.rindex("}")+1]); print(json.dumps({k:v for k,v in j.items() if not isinstance(v,(list,dict))}))
except Exception: print(t[-1500:])'; }
rc=0
echo "telegram:poll start"
timeout 540 node --env-file=.env --import tsx src/spokes/telegram/poll-cli.ts 2>&1 | summ || rc=1
if pgrep -f "user-data-dir=$HOME/.social-hub/gmessages-chrome" >/dev/null; then
  echo "gmessages:poll skipped: profile open in another Chrome (pairing window?)"
else
  echo "gmessages:poll start"
  timeout 900 node --env-file=.env --import tsx src/spokes/gmessages/poll-cli.ts --headless 2>&1 | summ
fi
exit $rc
