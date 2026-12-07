#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

echo "[1/8] Preflight tool check"
for tool in sha256sum bun node agy; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "missing required tool: $tool" >&2
    exit 1
  fi
done
echo "  bun:  $(bun --version)"
echo "  node: $(node --version)"
echo "  agy:  $(agy --version)"

echo "[2/8] Vendor checksum and file-set verification"
sha256sum --check --strict --quiet vendor/SHA256SUMS
expected_vendor=$(awk '{print $2}' vendor/SHA256SUMS | sort)
actual_vendor=$(find vendor -type f ! -name SHA256SUMS | sort)
if [ "$expected_vendor" != "$actual_vendor" ]; then
  echo "vendor file-set mismatch between vendor/SHA256SUMS and vendor/:" >&2
  diff -u <(printf '%s\n' "$expected_vendor") <(printf '%s\n' "$actual_vendor") >&2 || true
  exit 1
fi

echo "[3/8] Build ESM bundles"
./scripts/build.sh
for bundle in dist/hook.mjs dist/worker.mjs dist/mcp.mjs dist/cli.mjs; do
  if [ ! -s "$bundle" ]; then
    echo "missing or empty build bundle: $bundle" >&2
    exit 1
  fi
done

echo "[4/8] Strict Antigravity plugin validation"
validate_json=$(HOME="$scratch" agy plugin validate --strict --json "$root")
printf '%s\n' "$validate_json" | node -e '
const fs = require("node:fs");
const report = JSON.parse(fs.readFileSync(0, "utf8"));
const c = report.components || {};
const badFindings = (report.findings || []).filter(
  (f) => f && (f.severity === "error" || f.severity === "warning"),
);
if (report.name !== "agy-modpack") {
  throw new Error(`unexpected plugin name: ${report.name}`);
}
if (c.hooks !== 1 || c.mcpServers !== 1 || c.agents !== 2 || c.skills !== 4) {
  throw new Error(`unexpected components: ${JSON.stringify(c)}`);
}
if (badFindings.length > 0) {
  throw new Error(`unexpected findings: ${JSON.stringify(badFindings)}`);
}
'

echo "[5/8] Internal drift check"
bun run scripts/drift.ts

echo "[6/8] Strict TypeScript typecheck"
TSC_BIN="${TSC_BIN:-}"
if [ -z "$TSC_BIN" ]; then
  TSC_BIN=$(command -v tsc || true)
fi
if [ -z "$TSC_BIN" ]; then
  bun_cache="${BUN_INSTALL:-$HOME/.bun}/install/cache"
  for candidate in "$bun_cache"/typescript@5.*/bin/tsc "$bun_cache"/typescript@*/bin/tsc; do
    if [ -f "$candidate" ]; then
      TSC_BIN="$candidate"
      break
    fi
  done
fi
if [ -z "$TSC_BIN" ]; then
  echo "missing TypeScript compiler (set TSC_BIN)" >&2
  exit 1
fi
TSC_REAL=$(readlink -f "$TSC_BIN" 2>/dev/null || printf '%s' "$TSC_BIN")
TSC_PKG_DIR=$(cd "$(dirname "$TSC_REAL")/.." 2>/dev/null && pwd)
if [ -f "$TSC_PKG_DIR/lib/tsc.js" ]; then
  node "$TSC_PKG_DIR/lib/tsc.js" -p tsconfig.json --noEmit
else
  "$TSC_BIN" -p tsconfig.json --noEmit
fi

echo "[7/8] Test suite"
HOME="$scratch" AGY_MODPACK_DATA_DIR="$scratch/data" bun test

echo "[8/8] Refused-construct scan (any, !, as unknown as)"
TS_LIB="$TSC_PKG_DIR/lib/typescript.js"
if [ -f "$TS_LIB" ]; then
  node -e '
const fs = require("node:fs");
const path = require("node:path");
const ts = require(process.argv[1]);

const roots = ["src", "scripts", "tests"];
const files = [];
function walk(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "vendor" || entry.name === "dist" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
    } else if (entry.isFile() && /\.(ts|tsx|mts)$/.test(entry.name) && !/\.d\.(ts|mts)$/.test(entry.name)) {
      files.push(full);
    }
  }
}
for (const r of roots) walk(r);

function unwrapParens(expr) {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
  return cur;
}

const violations = [];
for (const file of files.sort()) {
  const source = fs.readFileSync(file, "utf8");
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  function visit(node) {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      violations.push(`${file}:${pos.line + 1}:${pos.character + 1} refused construct: any`);
    } else if (node.kind === ts.SyntaxKind.NonNullExpression) {
      const pos = sf.getLineAndCharacterOfPosition(node.getEnd() - 1);
      violations.push(`${file}:${pos.line + 1}:${pos.character + 1} refused construct: non-null assertion !`);
    } else if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
      const inner = unwrapParens(node.expression);
      if (
        (ts.isAsExpression(inner) || ts.isTypeAssertionExpression(inner)) &&
        inner.type.kind === ts.SyntaxKind.UnknownKeyword
      ) {
        const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        violations.push(`${file}:${pos.line + 1}:${pos.character + 1} refused construct: as unknown as`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
}

if (violations.length > 0) {
  for (const v of violations) console.error(v);
  process.exit(1);
}
console.log(`AST scan clean across ${files.length} files`);
' "$TS_LIB"
else
  if grep -rnP --include='*.ts' --include='*.tsx' --include='*.mts' '(\bany\b|(?<![=!<>])!(?!=)|\bas\s+unknown\s+as\b)' src/ scripts/ tests/; then
    echo "refused construct found" >&2
    exit 1
  fi
fi

echo "verify ok"
