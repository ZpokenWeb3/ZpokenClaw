#!/usr/bin/env bash
# ZpokenClaw installer — deploys all plugins and patches openclaw.json
# Usage: ./install.sh [--link] [--no-deps] [--judge-provider PROVIDER]
#
# Options:
#   --link           Symlink plugins instead of copying (dev mode)
#   --no-deps        Skip npm install
#   --judge-provider Set LLM judge provider key (default: first available)
#   --workspace DIR  Override workspace directory
#   --help           Show this help
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGINS_DIR="$SCRIPT_DIR/plugins"
EXT_DIR="${OPENCLAW_EXTENSIONS:-$HOME/.openclaw/extensions}"
CONFIG="$HOME/.openclaw/openclaw.json"
LINK_MODE=false
SKIP_DEPS=false
JUDGE_PROVIDER=""
WORKSPACE="$HOME/.openclaw/workspace"

# ── Parse args ─────────────────────────────────────────────────────
while [[ $# -gt 0 ]]; do
  case "$1" in
    --link)          LINK_MODE=true; shift ;;
    --no-deps)       SKIP_DEPS=true; shift ;;
    --judge-provider) JUDGE_PROVIDER="$2"; shift 2 ;;
    --workspace)     WORKSPACE="$2"; shift 2 ;;
    --help|-h)
      sed -n '2,9p' "$0" | sed 's/^# \?//'
      exit 0
      ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
done

# ── Colors ─────────────────────────────────────────────────────────
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; NC='\033[0m'
ok()   { echo -e "  ${GREEN}OK${NC}  $1"; }
warn() { echo -e "  ${YELLOW}!!${NC}  $1"; }
fail() { echo -e "  ${RED}ERR${NC} $1"; }
step() { echo -e "\n${CYAN}[$1/$TOTAL]${NC} $2"; }

# ── Plugin list (order matches architecture load order) ────────────
PLUGINS=(
  "service-registry"
  "zpokenclaw"
  "exec"
  "fs-tools"
  "docker-mgmt"
  "git-tools"
  "web-search"
  "plugin-scaffold"
)
TOTAL=5

# ── Preflight ──────────────────────────────────────────────────────
step 1 "Preflight checks"

if ! command -v node &>/dev/null; then
  fail "Node.js not found (need v18+)"
  exit 1
fi

NODE_MAJOR=$(node -e 'console.log(process.versions.node.split(".")[0])')
if [[ "$NODE_MAJOR" -lt 18 ]]; then
  fail "Node.js v${NODE_MAJOR} found, need v18+"
  exit 1
fi
ok "Node.js v$(node -v | tr -d 'v')"

if ! command -v jq &>/dev/null; then
  fail "jq not found (required for config patching)"
  exit 1
fi
ok "jq available"

if [[ ! -d "$PLUGINS_DIR" ]]; then
  fail "Plugins directory not found: $PLUGINS_DIR"
  exit 1
fi
ok "Source plugins: $PLUGINS_DIR"

mkdir -p "$EXT_DIR"
ok "Extensions dir: $EXT_DIR"

if [[ ! -f "$CONFIG" ]]; then
  warn "No openclaw.json found — creating minimal config"
  echo '{}' > "$CONFIG"
fi
ok "Config: $CONFIG"

# ── Deploy plugins ─────────────────────────────────────────────────
step 2 "Deploying ${#PLUGINS[@]} plugins"

DEPLOYED=0
for plugin in "${PLUGINS[@]}"; do
  src="$PLUGINS_DIR/$plugin"
  dst="$EXT_DIR/$plugin"

  if [[ ! -d "$src" ]]; then
    fail "$plugin — source not found: $src"
    continue
  fi

  # Read manifest id for verification
  manifest_id=$(jq -r '.id' "$src/openclaw.plugin.json" 2>/dev/null || echo "")
  if [[ "$manifest_id" != "$plugin" ]]; then
    fail "$plugin — manifest id mismatch (got '$manifest_id', expected '$plugin')"
    continue
  fi

  if $LINK_MODE; then
    rm -rf "$dst"
    ln -sf "$src" "$dst"
    ok "$plugin -> $src (symlink)"
  else
    if [[ -d "$dst" ]]; then
      # Preserve node_modules if they exist
      if [[ -d "$dst/node_modules" ]]; then
        mv "$dst/node_modules" "/tmp/_zpkn_nm_${plugin}" 2>/dev/null || true
      fi
      rm -rf "$dst"
    fi
    cp -r "$src" "$dst"
    # Restore node_modules
    if [[ -d "/tmp/_zpkn_nm_${plugin}" ]]; then
      mv "/tmp/_zpkn_nm_${plugin}" "$dst/node_modules"
    fi
    ok "$plugin (copied)"
  fi
  DEPLOYED=$((DEPLOYED + 1))
done

echo -e "  Deployed: $DEPLOYED/${#PLUGINS[@]}"

# ── Install dependencies ───────────────────────────────────────────
step 3 "Installing dependencies"

if $SKIP_DEPS; then
  warn "Skipped (--no-deps)"
else
  for plugin in "${PLUGINS[@]}"; do
    dst="$EXT_DIR/$plugin"
    if [[ -f "$dst/package.json" ]] && [[ ! -d "$dst/node_modules" ]]; then
      (cd "$dst" && npm install --omit=dev --silent 2>&1) || true
      ok "$plugin"
    elif [[ -d "$dst/node_modules" ]]; then
      ok "$plugin (cached)"
    fi
  done
fi

# ── Patch openclaw.json ───────────────────────────────────────────
step 4 "Patching config"

# Backup
cp "$CONFIG" "${CONFIG}.bak.$(date +%s)"
ok "Backup created"

# Auto-detect judge provider if not specified
if [[ -z "$JUDGE_PROVIDER" ]]; then
  JUDGE_PROVIDER=$(jq -r '
    .models.providers // {} | to_entries[]
    | select(.value.models | length > 0)
    | .key' "$CONFIG" 2>/dev/null | head -1)
  if [[ -n "$JUDGE_PROVIDER" ]]; then
    ok "Auto-detected judge provider: $JUDGE_PROVIDER"
  else
    warn "No model provider found in config — judge will be disabled"
  fi
fi

JUDGE_MODEL=""
if [[ -n "$JUDGE_PROVIDER" ]]; then
  JUDGE_MODEL=$(jq -r --arg p "$JUDGE_PROVIDER" \
    '.models.providers[$p].models[0].id // ""' "$CONFIG" 2>/dev/null)
fi

NOW=$(date -u +"%Y-%m-%dT%H:%M:%S.000Z")

# Build entries and installs patches
ENTRIES_PATCH=$(cat <<ENDJSON
{
  "service-registry": {
    "enabled": true,
    "config": {
      "budgetMemoryMb": 3072,
      "budgetCpuShares": 2048,
      "probeIntervalMs": 60000,
      "toolServiceMap": {
        "oc_web_search": "web-search",
        "sandbox_exec": "exec"
      }
    }
  },
  "zpokenclaw": {
    "enabled": true,
    "config": {
      "mode": "strict",
      "maxIterations": 2,
      "enableOutboundGate": true,
      "enableContextInjection": true,
      "enableDelegationGate": true,
      "enableToolResultGate": true,
      "enableLlmJudge": true,
      "judgeProvider": "${JUDGE_PROVIDER}",
      "judgeModel": "${JUDGE_MODEL}",
      "judgeTimeoutMs": 30000,
      "judgeConfidenceThreshold": 0.7
    }
  },
  "exec": {
    "enabled": true,
    "config": {
      "workspaceDir": "${WORKSPACE}"
    }
  },
  "fs-tools": {
    "enabled": true,
    "config": {
      "allowedDirs": ["${WORKSPACE}", "/tmp"]
    }
  },
  "docker-mgmt": {
    "enabled": true
  },
  "git-tools": {
    "enabled": true,
    "config": {
      "allowedDirs": ["${WORKSPACE}", "${EXT_DIR}", "/tmp"]
    }
  },
  "web-search": {
    "enabled": true,
    "config": {
      "searchApiUrl": "http://127.0.0.1:3479"
    }
  },
  "plugin-scaffold": {
    "enabled": true
  }
}
ENDJSON
)

INSTALLS_PATCH="{"
for plugin in "${PLUGINS[@]}"; do
  dst="$EXT_DIR/$plugin"
  ver=$(jq -r '.version // "1.0.0"' "$dst/package.json" 2>/dev/null)
  [[ "$INSTALLS_PATCH" != "{" ]] && INSTALLS_PATCH+=","
  INSTALLS_PATCH+="\"${plugin}\":{\"source\":\"path\",\"sourcePath\":\"${dst}\",\"installPath\":\"${dst}\",\"version\":\"${ver}\",\"installedAt\":\"${NOW}\"}"
done
INSTALLS_PATCH+="}"

# Merge into config (preserves existing keys, overwrites plugin entries)
jq --argjson entries "$ENTRIES_PATCH" \
   --argjson installs "$INSTALLS_PATCH" '
  .plugins.entries = ((.plugins.entries // {}) | to_entries | map(select(
    .key as $k | ["service-registry","zpokenclaw","exec","fs-tools","docker-mgmt","git-tools","web-search","plugin-scaffold"] | index($k) | not
  )) | from_entries) * $entries |
  .plugins.installs = ((.plugins.installs // {}) | to_entries | map(select(
    .key as $k | ["service-registry","zpokenclaw","exec","fs-tools","docker-mgmt","git-tools","web-search","plugin-scaffold"] | index($k) | not
  )) | from_entries) * $installs
' "$CONFIG" > "${CONFIG}.tmp" && mv "${CONFIG}.tmp" "$CONFIG"

ok "Plugin entries + installs patched"

# ── Summary ────────────────────────────────────────────────────────
step 5 "Done"

echo -e "
  Plugins deployed: ${GREEN}${DEPLOYED}/${#PLUGINS[@]}${NC}
  Config:           $CONFIG
  Judge:            ${JUDGE_PROVIDER:-disabled}/${JUDGE_MODEL:-n/a}

  Next steps:
    ${CYAN}openclaw gateway restart${NC}   — reload plugins
    ${CYAN}./doctor.sh${NC}                — verify everything works
"
