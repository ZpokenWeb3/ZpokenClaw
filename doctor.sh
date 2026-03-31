#!/usr/bin/env bash
# ZpokenClaw doctor — verifies full installation health
# Usage: ./doctor.sh [--fix] [--json]
#
# Checks:
#   1. Plugin deployment  — all 8 plugins present with correct IDs
#   2. Dependencies       — node_modules installed
#   3. Config integrity   — openclaw.json entries match manifests
#   4. Gateway status     — systemd service running
#   5. Services health    — SearXNG, search-api, sandbox image
#   6. Judge provider     — configured and reachable
set -uo pipefail

EXT_DIR="${OPENCLAW_EXTENSIONS:-$HOME/.openclaw/extensions}"
CONFIG="$HOME/.openclaw/openclaw.json"
FIX_MODE=false
JSON_MODE=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --fix)  FIX_MODE=true; shift ;;
    --json) JSON_MODE=true; shift ;;
    --help|-h) sed -n '2,8p' "$0" | sed 's/^# \?//'; exit 0 ;;
    *) shift ;;
  esac
done

# ── Colors ─────────────────────────────────────────────────────────
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; BOLD='\033[1m'; NC='\033[0m'
PASS=0; WARN=0; FAIL=0

pass() { ((PASS++)); $JSON_MODE || echo -e "  ${GREEN}PASS${NC}  $1"; }
warn() { ((WARN++)); $JSON_MODE || echo -e "  ${YELLOW}WARN${NC}  $1"; }
fail() { ((FAIL++)); $JSON_MODE || echo -e "  ${RED}FAIL${NC}  $1"; }
section() { $JSON_MODE || echo -e "\n${BOLD}$1${NC}"; }

PLUGINS=(service-registry zpokenclaw exec fs-tools docker-mgmt git-tools web-search plugin-scaffold)

# ══════════════════════════════════════════════════════════════════
section "1. Plugin deployment"
# ══════════════════════════════════════════════════════════════════

for plugin in "${PLUGINS[@]}"; do
  dst="$EXT_DIR/$plugin"
  manifest="$dst/openclaw.plugin.json"

  if [[ ! -d "$dst" ]]; then
    # Check legacy oc12-* directory
    legacy="$EXT_DIR/oc12-$plugin"
    if [[ -d "$legacy" ]]; then
      warn "$plugin — deployed at legacy path oc12-$plugin"
    else
      fail "$plugin — not deployed"
    fi
    continue
  fi

  if [[ ! -f "$manifest" ]]; then
    fail "$plugin — missing openclaw.plugin.json"
    continue
  fi

  manifest_id=$(jq -r '.id' "$manifest" 2>/dev/null)
  pkg_name=$(jq -r '.name' "$dst/package.json" 2>/dev/null)

  if [[ "$manifest_id" != "$plugin" ]]; then
    fail "$plugin — manifest id='$manifest_id' (expected '$plugin')"
  elif [[ "$pkg_name" != "$plugin" ]]; then
    warn "$plugin — package.json name='$pkg_name' (should be '$plugin', causes hint warnings)"
    if $FIX_MODE; then
      jq --arg n "$plugin" '.name = $n' "$dst/package.json" > "$dst/package.json.tmp" \
        && mv "$dst/package.json.tmp" "$dst/package.json"
      pass "$plugin — fixed package.json name"
    fi
  else
    pass "$plugin"
  fi
done

# ══════════════════════════════════════════════════════════════════
section "2. Dependencies"
# ══════════════════════════════════════════════════════════════════

for plugin in "${PLUGINS[@]}"; do
  dst="$EXT_DIR/$plugin"
  if [[ ! -d "$dst" ]]; then continue; fi

  deps=$(jq -r '.dependencies // {} | keys[]' "$dst/package.json" 2>/dev/null)
  if [[ -z "$deps" ]]; then
    pass "$plugin (no deps)"
    continue
  fi

  if [[ ! -d "$dst/node_modules" ]]; then
    fail "$plugin — node_modules missing"
    if $FIX_MODE; then
      (cd "$dst" && npm install --omit=dev --silent 2>&1) && pass "$plugin — fixed (npm install)"
    fi
  else
    pass "$plugin"
  fi
done

# ══════════════════════════════════════════════════════════════════
section "3. Config integrity"
# ══════════════════════════════════════════════════════════════════

if [[ ! -f "$CONFIG" ]]; then
  fail "openclaw.json not found at $CONFIG"
else
  for plugin in "${PLUGINS[@]}"; do
    # Check entries
    entry=$(jq -r --arg p "$plugin" '.plugins.entries[$p] // empty' "$CONFIG" 2>/dev/null)
    if [[ -z "$entry" ]]; then
      # Check if old oc12-* key exists
      old_entry=$(jq -r --arg p "oc12-$plugin" '.plugins.entries[$p] // empty' "$CONFIG" 2>/dev/null)
      if [[ -n "$old_entry" ]]; then
        fail "$plugin — config uses legacy key 'oc12-$plugin'"
      else
        fail "$plugin — missing from plugins.entries"
      fi
    else
      enabled=$(echo "$entry" | jq -r '.enabled // true')
      if [[ "$enabled" == "false" ]]; then
        warn "$plugin — disabled in config"
      else
        pass "$plugin — entry OK"
      fi
    fi

    # Check installs
    install=$(jq -r --arg p "$plugin" '.plugins.installs[$p] // empty' "$CONFIG" 2>/dev/null)
    if [[ -z "$install" ]]; then
      old_install=$(jq -r --arg p "oc12-$plugin" '.plugins.installs[$p] // empty' "$CONFIG" 2>/dev/null)
      if [[ -n "$old_install" ]]; then
        warn "$plugin — installs uses legacy key 'oc12-$plugin'"
      else
        warn "$plugin — missing from plugins.installs"
      fi
    else
      pass "$plugin — install record OK"
    fi
  done

  # Check for zpokenclaw judge config
  judge_provider=$(jq -r '.plugins.entries.zpokenclaw.config.judgeProvider // empty' "$CONFIG" 2>/dev/null)
  if [[ -z "$judge_provider" ]]; then
    warn "zpokenclaw judge provider not configured"
  else
    provider_exists=$(jq -r --arg p "$judge_provider" '.models.providers[$p] // empty' "$CONFIG" 2>/dev/null)
    if [[ -z "$provider_exists" ]]; then
      fail "Judge provider '$judge_provider' not found in models.providers — judge will silently disable!"
    else
      judge_model=$(jq -r '.plugins.entries.zpokenclaw.config.judgeModel // empty' "$CONFIG" 2>/dev/null)
      model_exists=$(jq -r --arg p "$judge_provider" --arg m "$judge_model" \
        '.models.providers[$p].models[] | select(.id == $m) | .id' "$CONFIG" 2>/dev/null)
      if [[ -z "$model_exists" ]] && [[ -n "$judge_model" ]]; then
        warn "Judge model '$judge_model' not found in provider '$judge_provider' — will use first available"
      else
        pass "Judge: $judge_provider / $judge_model"
      fi
    fi
  fi

  # Check toolServiceMap references
  tsm_web=$(jq -r '.plugins.entries["service-registry"].config.toolServiceMap.oc_web_search // empty' "$CONFIG" 2>/dev/null)
  tsm_exec=$(jq -r '.plugins.entries["service-registry"].config.toolServiceMap.sandbox_exec // empty' "$CONFIG" 2>/dev/null)
  if [[ "$tsm_web" == "oc12-"* ]] || [[ "$tsm_exec" == "oc12-"* ]]; then
    fail "toolServiceMap uses legacy oc12-* plugin IDs"
  elif [[ -n "$tsm_web" ]] && [[ -n "$tsm_exec" ]]; then
    pass "toolServiceMap references OK"
  fi
fi

# ══════════════════════════════════════════════════════════════════
section "4. Gateway status"
# ══════════════════════════════════════════════════════════════════

GW_PORT=$(jq -r '.gateway.port // 18789' "$CONFIG" 2>/dev/null)

if systemctl --user is-active openclaw-gateway.service &>/dev/null; then
  pass "systemd service: active"
else
  fail "systemd service: not running"
fi

GW_HTTP=$(curl -s -o /dev/null -w "%{http_code}" --max-time 5 "http://127.0.0.1:${GW_PORT}/" 2>/dev/null || echo "000")
if [[ "$GW_HTTP" != "000" ]]; then
  pass "Gateway HTTP: port $GW_PORT responding (HTTP $GW_HTTP)"
else
  fail "Gateway HTTP: port $GW_PORT not responding"
fi

# ══════════════════════════════════════════════════════════════════
section "5. Services health"
# ══════════════════════════════════════════════════════════════════

# SearXNG
if curl -sf -o /dev/null --max-time 3 "http://127.0.0.1:8888/" 2>/dev/null; then
  pass "SearXNG: port 8888 OK"
else
  warn "SearXNG: port 8888 not responding (web-search will fail)"
fi

# Search API
if curl -sf -o /dev/null --max-time 3 "http://127.0.0.1:3479/health" 2>/dev/null; then
  pass "Search API: port 3479 OK"
else
  warn "Search API: port 3479 not responding (web-search will fail)"
fi

# Sandbox image
if docker image inspect zpkn-sandbox:latest &>/dev/null; then
  pass "Sandbox image: zpkn-sandbox:latest exists"
else
  warn "Sandbox image: zpkn-sandbox:latest not built (sandbox_exec will fail)"
  SANDBOX_DF="$EXT_DIR/exec/sandbox/Dockerfile"
  if [[ -f "$SANDBOX_DF" ]]; then
    $JSON_MODE || echo -e "        Fix: ${CYAN}docker build $EXT_DIR/exec/sandbox/ -t zpkn-sandbox:latest${NC}"
    if $FIX_MODE; then
      echo "  Building sandbox image..."
      docker build "$EXT_DIR/exec/sandbox/" -t zpkn-sandbox:latest -q && pass "Sandbox image built"
    fi
  fi
fi

# Docker socket
if docker info &>/dev/null; then
  pass "Docker: accessible"
else
  fail "Docker: not accessible (exec, docker-mgmt, service-registry need it)"
fi

# ══════════════════════════════════════════════════════════════════
section "6. Judge provider"
# ══════════════════════════════════════════════════════════════════

if [[ -n "${judge_provider:-}" ]] && [[ -n "${provider_exists:-}" ]]; then
  base_url=$(jq -r --arg p "$judge_provider" '.models.providers[$p].baseUrl // empty' "$CONFIG" 2>/dev/null)
  if [[ -n "$base_url" ]]; then
    # Try to reach the provider (check port is listening, don't require -f since proxies may return empty)
    JUDGE_HTTP=$(curl -s -o /dev/null -w "%{http_code}" --max-time 5 "${base_url}/models" 2>/dev/null || echo "000")
    if [[ "$JUDGE_HTTP" != "000" ]]; then
      pass "Judge endpoint reachable: $base_url (HTTP $JUDGE_HTTP)"
    else
      # Fallback: check if port is at least listening
      JUDGE_PORT=$(echo "$base_url" | grep -oP ':\K[0-9]+' | tail -1)
      if [[ -n "$JUDGE_PORT" ]] && ss -tlnp 2>/dev/null | grep -q ":${JUDGE_PORT} "; then
        pass "Judge endpoint port $JUDGE_PORT listening (proxy may require auth)"
      else
        warn "Judge endpoint not reachable: $base_url"
      fi
    fi
  fi
else
  warn "Judge provider not configured or not found — skipping reachability check"
fi

# ══════════════════════════════════════════════════════════════════
section "Summary"
# ══════════════════════════════════════════════════════════════════

TOTAL=$((PASS + WARN + FAIL))

if $JSON_MODE; then
  echo "{\"pass\":$PASS,\"warn\":$WARN,\"fail\":$FAIL,\"total\":$TOTAL}"
else
  echo -e "
  ${GREEN}PASS${NC}: $PASS  ${YELLOW}WARN${NC}: $WARN  ${RED}FAIL${NC}: $FAIL  Total: $TOTAL
"
  if [[ $FAIL -eq 0 ]] && [[ $WARN -eq 0 ]]; then
    echo -e "  ${GREEN}All checks passed. ZpokenClaw is healthy.${NC}"
  elif [[ $FAIL -eq 0 ]]; then
    echo -e "  ${YELLOW}No critical issues. $WARN warning(s) — review above.${NC}"
  else
    echo -e "  ${RED}$FAIL critical issue(s) found. Run with --fix to auto-repair.${NC}"
  fi
  echo
fi

exit $FAIL
