#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
policy="$root/scripts/release-change-policy.sh"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
passed=0 failed=0
pass() {
  echo "[PASS] $1"
  passed=$((passed + 1))
}
fail() {
  echo "[FAIL] $1: $2" >&2
  failed=$((failed + 1))
}

case_result() {
  local name=$1 expected=$2 paths=$3 message=${4:-}
  printf '%s\n' "$paths" >"$work/paths"
  set +e
  output=$(bash "$policy" --paths-file "$work/paths" --head-commit-message "$message" 2>&1)
  rc=$?
  set -e
  if [ "$expected" = error ] && [ "$rc" -ne 0 ]; then
    pass "$name"
    return
  fi
  if [ "$rc" -eq 0 ] && grep -qxF "eligible=$expected" <<<"$output"; then pass "$name"; else fail "$name" "exit=$rc $output"; fi
}

case_result 'runtime input is eligible' true 'src/extension.ts'
case_result 'Node runtime selection is eligible' true '.nvmrc'
case_result 'shipped content is eligible' true $'resources/logo.svg\nREADME.md'
case_result 'default localization bundle is eligible' true 'package.nls.json'
case_result 'top-level localization bundles are eligible' true 'package.nls.ar.json'
case_result 'managed sync is ineligible' false $'.github/workflows/translation-audit.yml\nAGENTS.md'
case_result 'CI, test, documentation and governance are ineligible' false $'.github/workflows/ci.yml\ntests/test-example.sh\ndocs/guide.md\n.claude/governance.json'
case_result 'deleted legacy resource coverage tooling is ineligible' false 'scripts/update-resource-coverage.ts'
case_result 'Jest configuration is ineligible' false 'jest.config.js'
case_result 'release policy implementation is ineligible' false 'scripts/release-change-policy.sh'
case_result 'npm installation configuration is eligible' true '.npmrc'
case_result 'VSIX content filters are eligible' true '.vscodeignore'
case_result 'editor host test configuration is ineligible' false '.vscode-test.mjs'
case_result 'editor launch helper is ineligible' false 'scripts/launch-editor.mjs'
case_result 'private lint workspace is ineligible' false $'tooling/eslint/package.json\ntooling/eslint/index.mjs'
case_result 'other tooling surfaces fail closed' error 'tooling/new-runtime/index.ts'
case_result 'other editor launch scripts fail closed' error 'scripts/launch-other-editor.mjs'
case_result 'mixed runtime and private tooling remains eligible' true $'src/extension.ts\n.npmrc\n.vscodeignore\n.vscode-test.mjs\nscripts/launch-editor.mjs\ntooling/eslint/package.json'
case_result 'unknown paths fail closed' error 'new-product-surface/file.ts'
case_result 'release bump commit cannot recurse' false 'package.json' 'chore(release): v2.1.207-260814230728'

echo "Results: $passed passed, $failed failed"
[ "$failed" -eq 0 ]
