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

echo "local CI on $(git rev-parse --short HEAD), log: $log"
step "install" "bun install --frozen-lockfile"
step "lint and format" "bun run lint"
step "shell scripts" "shellcheck install.sh deploy/*.sh deploy/backup/*.sh scripts/*.sh"
step "boundaries check's own test" "bun test scripts/check-boundaries.test.ts"
step "geometry check's own test" "bun test scripts/geometry/check.test.ts"
step "every test file has a CI job, and the other scripts' own tests" "bun test scripts/check-ci-tests.test.ts scripts/doug-texts-from-image.test.ts scripts/i18n*.test.ts scripts/source-offer.test.ts"
step "invariants verifier and dead-code auditor" "bun test scripts/verify-invariants.test.ts scripts/dead-code-report.test.ts && bun run check:invariants"
step "dependency licenses" "bun test scripts/check-licenses.test.ts && bun run check:licenses"
step "typecheck" "bun run typecheck"
step "build web and server" "bun run build"
# A drift check that finds a difference leaves the generated files behind; they are removed so the tree stays as it was.
step "migrations up to date with the schema" \
  "bun run db:generate ci-drift-check < /dev/null; s=\$(git status --porcelain -- packages/db/migrations); echo \"\$s\"; if [ -n \"\$s\" ]; then git checkout -- packages/db/migrations; git clean -fdq -- packages/db/migrations; exit 1; fi"
step "migrations keep the running version working" "bun test scripts/check-migrations.test.ts && bun run check:migrations"
step "deploy and backup scripts" "bun test --parallel --no-isolate --timeout 30000 ./deploy"
step "test backend 1/3" "bun test --parallel --no-isolate --timeout 30000 packages/engine/test/[a-m]*.test.ts"
step "test backend 2/3" "bun test --parallel --no-isolate --timeout 30000 packages/engine/test/[!a-m]*.test.ts packages/engine/test/autonomy packages/engine/test/conformance packages/adapters packages/config packages/db packages/modules packages/providers packages/client packages/i18n packages/tokens packages/setup packages/live packages/cli"
step "test backend 3/3" "bun test --parallel --no-isolate --timeout 30000 apps/server apps/extension"
geometry=$(mktemp -d "${TMPDIR:-/tmp}/agentes-geometry.XXXXXX")
step "test web and design system" "GEOMETRY_OUT=$geometry bun test --parallel --preload ./scripts/geometry/capture.ts apps/web packages/ui"
step "geometry" "bun run check:geometry $geometry --text-size xs,xl"
rm -rf "$geometry"
step "test new event dialog alone" "RUN_NEW_EVENT=1 bun test --timeout 20000 apps/web/test/new-event.test.tsx"
step "test phone and desktop apps" "bun test --parallel apps/mobile/test apps/desktop/test"
# On a branch, scan commits added since origin/main (already scanned on main); fall back to HEAD when on main or detached.
branch=$(git symbolic-ref --short -q HEAD || true)
gitleaks_range=HEAD
if [ -n "$branch" ] && [ "$branch" != main ] && git rev-parse --verify --quiet origin/main > /dev/null; then
  gitleaks_range="origin/main..HEAD"
fi
step "secret scan" "gitleaks git --config .gitleaks.toml --log-opts=\"$gitleaks_range\" --no-banner --redact --exit-code 1 ."
step "boundaries" "bun run check:boundaries"

printf '%s\n' "${results[@]}"
echo "log: $log"
exit $failed
