#!/usr/bin/env bash
# Every check of .github/workflows/ci.yml that runs without Docker, in the same order, on this checkout.
# Prints a PASS/FAIL table and exits non-zero if any step fails; each step's output is in the log it names.
# The image boot (CI's compose job) and the PostgreSQL tests (its test-postgres job) need Docker and are not run here.
# Usage: bun run ci:local
set -u
cd "$(dirname "$0")/.." || exit 2
log=$(mktemp "${TMPDIR:-/tmp}/agentes-ci-local.XXXXXX")
export CI=true
results=()
failed=0

step() {
  local name=$1 command=$2
  printf '\n=== %s\n' "$name" >> "$log"
  local t0=$SECONDS
  if (eval "$command") >> "$log" 2>&1; then
    results+=("PASS  $name ($((SECONDS - t0))s)")
  else
    results+=("FAIL  $name ($((SECONDS - t0))s)")
    failed=1
  fi
}

need() {
  command -v "$1" > /dev/null || { echo "missing: $1 ($2)" >&2; exit 2; }
}
need bun "https://bun.sh"
need shellcheck "brew install shellcheck, or apt-get install shellcheck"
need gitleaks "brew install gitleaks, or https://github.com/gitleaks/gitleaks/releases"

# The tests run as CI runs them, each file in a process of its own (--parallel), but with fewer workers on a busy
# computer: three for every four cores, as CI's web job, and at most one for every 3 GB of available memory (a
# worker holds about 1.2 GB). One process for a whole step, as before, grew to 12-17 GB and was killed for memory
# on a shared server. TEST_WORKERS overrides.
cores=$(nproc 2> /dev/null || sysctl -n hw.ncpu 2> /dev/null || echo 4)
mem_gb=$(awk '/^MemAvailable:/ { print int($2 / 1048576) }' /proc/meminfo 2> /dev/null)
workers=$((cores * 3 / 4))
[ -n "$mem_gb" ] && [ $((mem_gb / 3)) -lt "$workers" ] && workers=$((mem_gb / 3))
[ "$workers" -ge 1 ] || workers=1
workers=${TEST_WORKERS:-$workers}
echo "local CI on $(git rev-parse --short HEAD), log: $log, $workers test workers"
step "install" "bun install --frozen-lockfile"
step "lint and format" "bun run lint"
step "shell scripts" "shellcheck install.sh deploy/*.sh deploy/backup/*.sh scripts/*.sh"
step "boundaries check's own test" "bun test scripts/check-boundaries.test.ts"
step "geometry check's own test" "bun test scripts/geometry/check.test.ts"
step "every test file has a CI job, and the other scripts' own tests" "bun test scripts/check-ci-tests.test.ts scripts/doug-texts-from-image.test.ts scripts/i18n*.test.ts scripts/source-offer.test.ts"
step "invariants verifier and dead-code auditor" "bun test scripts/verify-invariants.test.ts scripts/dead-code-report.test.ts && bun run check:invariants"
if python3 -c 'import sys, ctypes.util; sys.exit(not ctypes.util.find_library("z3"))'; then
  step "formal models" "bun run check:proofs"
else
  results+=("SKIP  formal models (requires Python 3 and libz3)")
fi
step "dependency licenses" "bun test scripts/check-licenses.test.ts && bun run check:licenses"
step "typecheck" "bun run typecheck"
step "build web and server" "bun run build"
# A drift check that finds a difference leaves the generated files behind; they are removed so the tree stays as it was.
step "migrations up to date with the schema" \
  "bun run db:generate ci-drift-check < /dev/null; s=\$(git status --porcelain -- packages/db/migrations); echo \"\$s\"; if [ -n \"\$s\" ]; then git checkout -- packages/db/migrations; git clean -fdq -- packages/db/migrations; exit 1; fi"
step "migrations keep the running version working" "bun test scripts/check-migrations.test.ts && bun run check:migrations"
step "deploy and backup scripts" "bun test --parallel=$workers ./deploy"
step "test backend 1/3" "bun test --parallel=$workers packages/engine/test/[a-m]*.test.ts"
step "test backend 2/3" "bun test --parallel=$workers packages/engine/test/[!a-m]*.test.ts packages/engine/test/autonomy packages/engine/test/conformance packages/adapters packages/config packages/db packages/modules packages/providers packages/client packages/i18n packages/tokens packages/setup packages/live packages/cli"
step "test backend 3/3" "bun test --parallel=$workers apps/server apps/extension"
geometry=$(mktemp -d "${TMPDIR:-/tmp}/agentes-geometry.XXXXXX")
step "test web and design system" "GEOMETRY_OUT=$geometry bun test --parallel=$workers --preload ./scripts/geometry/capture.ts apps/web packages/ui"
step "geometry" "bun run check:geometry $geometry --text-size xs,xl"
rm -rf "$geometry"
step "test new event dialog alone" "RUN_NEW_EVENT=1 bun test --timeout 20000 apps/web/test/new-event.test.tsx"
step "test phone and desktop apps" "bun test --parallel=$workers apps/mobile/test apps/desktop/test"
# This branch's own history: other local branches' commits are theirs to scan.
step "secret scan" "gitleaks git --config .gitleaks.toml --log-opts=HEAD --no-banner --redact --exit-code 1 ."
step "boundaries" "bun run check:boundaries"

printf '%s\n' "${results[@]}"
echo "log: $log"
exit $failed
