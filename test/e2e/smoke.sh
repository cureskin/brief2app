#!/usr/bin/env bash
# Nightly live E2E: run a tiny brief headless; auto-approve each pending gate (fixture approver)
# and resume, until the run finishes or MAX_ROUNDS is hit. Needs a logged-in claude CLI on PATH (run locally: npm run e2e).
set -euo pipefail
P=$(cd "$(dirname "$0")/../.." && pwd)
W=${RUNNER_TEMP:-$(mktemp -d)}/b2a-e2e
MODEL=${E2E_MODEL:-claude-sonnet-5-5}
MAX_ROUNDS=${MAX_ROUNDS:-8}
rm -rf "$W" && mkdir -p "$W" && cd "$W"
git init -q && git config user.email e2e@example.com && git config user.name e2e
cp "$P/test/fixtures/brief.md" brief.md
B() { node "$P/bin/brief2app.mjs" "$@"; }
C() { claude -p "$1" --plugin-dir "$P" --model "$MODEL" --permission-mode acceptEdits \
  --allowedTools "Bash,Read,Write,Edit,Glob,Grep,Agent,Skill" --max-turns 200; }

C "/brief2app:build brief.md --headless"
for _ in $(seq "$MAX_ROUNDS"); do
  RUN=$(cat .brief2app/active-run 2>/dev/null || ls -t .brief2app/runs | head -1)
  PG=.brief2app/runs/$RUN/pending-gate.json
  if [ ! -f "$PG" ]; then break; fi
  GATE=$(node -p "require('./$PG').gate")
  PHASE=$(node -p "require('./$PG').phase || ''")
  if [ "$GATE" = G1 ]; then B gaps apply "$RUN" --accept "$(B gaps list "$RUN" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).filter(g=>!g.humanDecision).map(g=>g.id).join(",")))')"; fi
  B approve "$RUN" --gate "$GATE" ${PHASE:+--phase "$PHASE"} --comment "e2e auto-approve"
  rm -f "$PG"
  C "/brief2app:build --resume $RUN"
done
B status "$RUN"
# The run must finish; a run still awaiting approval after MAX_ROUNDS is a failure.
node -e "const s=require('./.brief2app/runs/$RUN/run-state.json'); if (s.status !== 'done') { let g = ''; try { g = ' pending gate ' + JSON.stringify(require('./.brief2app/runs/$RUN/pending-gate.json')) } catch {} console.error('run status', s.status + g); process.exit(1) }"
# The generated app's own test suite must pass.
if [ -f package.json ]; then
  npm ci && npm test
fi
