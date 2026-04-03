#!/usr/bin/env python3
"""
OpenClaw Daemon v2.1 — Hardened Autonomous Agent Orchestrator

VM-level hardening:
- PID-based lockfile with stale lock detection and auto-cleanup
- LLM API calls wrapped in a hard timeout (prevents infinite hangs)
- Retry with exponential backoff on transient LLM failures
- Process-group kills to prevent zombie child processes
- Output-size caps on all command and worker execution
- Validated compaction with pre-compaction backup
- Scratchpad size enforcement
- Inline log rotation for daemon.log and cycle_history.jsonl
- Startup permission and environment verification
"""

import os
import sys
import re
import json
import subprocess
import signal
import time
import fcntl
import shutil
from datetime import datetime, timezone
from pathlib import Path
from threading import Thread

# =============================================================================
# CONFIGURATION
# =============================================================================

WORKSPACE = "/opt/openclaw/"
TOKEN_LIMIT = 45000           # Hard ceiling for context assembly
SCRATCHPAD_MAX_LINES = 200    # Max lines before scratchpad is trimmed
COMMAND_OUTPUT_MAX = 100       # Max lines captured from any single command
WORKER_TIMEOUT = 120           # Seconds before a worker script is killed
LLM_CALL_TIMEOUT = 600         # Seconds before an LLM API call is forcibly killed
LLM_RETRY_ATTEMPTS = 3        # Number of retries on transient LLM failures
LLM_RETRY_BACKOFF = 5         # Base seconds between retries (doubles each attempt)
STALE_LOCK_SECONDS = 900      # 15 min — if lockfile PID is dead OR older than this, stale
LOCKFILE = os.path.join(WORKSPACE, "openclaw.lock")
CYCLE_LOG = os.path.join(WORKSPACE, "logs", "cycle_history.jsonl")
DAEMON_LOG = os.path.join(WORKSPACE, "logs", "daemon.log")

# Log size limits (inline rotation)
DAEMON_LOG_MAX_BYTES = 10 * 1024 * 1024   # 10 MB
CYCLE_LOG_MAX_BYTES = 10 * 1024 * 1024    # 10 MB

# --- LLM PROVIDER ---
# Set these via environment variables or /opt/openclaw/.env
LLM_PROVIDER = os.environ.get("OPENCLAW_LLM_PROVIDER", "gemini")
LLM_API_KEY = os.environ.get("OPENCLAW_API_KEY", "")
LLM_MODEL = os.environ.get("OPENCLAW_MODEL", "gemini-2.0-flash")


# =============================================================================
# UTILITIES
# =============================================================================

def log(msg, level="INFO"):
    ts = datetime.now(timezone.utc).isoformat()
    print(f"[{ts}] [{level}] {msg}", flush=True)

def read_file(filepath):
    try:
        return Path(filepath).read_text(encoding="utf-8")
    except FileNotFoundError:
        return ""
    except Exception as e:
        log(f"Failed to read {filepath}: {e}", "ERROR")
        return ""

def write_file(filepath, content):
    """Atomic write: write to tmp file then rename to prevent torn reads."""
    try:
        tmp = filepath + ".tmp"
        Path(tmp).write_text(content, encoding="utf-8")
        os.replace(tmp, filepath)
    except Exception as e:
        log(f"Failed to write {filepath}: {e}", "ERROR")

def append_file(filepath, content):
    try:
        with open(filepath, "a", encoding="utf-8") as f:
            f.write(content)
    except Exception as e:
        log(f"Failed to append to {filepath}: {e}", "ERROR")

def send_telegram(message):
    """Send a Telegram message via bot API. Returns True on success."""
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "")
    chat_id = os.environ.get("TELEGRAM_CHAT_ID", "")
    if not token or not chat_id:
        log("Telegram credentials not set, skipping message", "WARN")
        return False
    if len(message) > 4000:
        message = message[:3950] + "\n\n...(truncated)"
    try:
        data = urllib.parse.urlencode({
            "chat_id": chat_id,
            "text": message,
            "parse_mode": "Markdown",
        }).encode()
        req = urllib.request.Request(
            f"https://api.telegram.org/bot{token}/sendMessage",
            data=data, method="POST"
        )
        urllib.request.urlopen(req, timeout=15)
        log(f"Telegram message sent ({len(message)} chars)")
        return True
    except Exception as e:
        log(f"Telegram send failed: {e}", "ERROR")
        return False


def count_tokens_approx(text):
    """
    Approximate token count. 1 token ≈ 4 characters for English text.
    For exact counting, install tiktoken: pip install tiktoken
    and replace this with the tiktoken-based version below.
    """
    return len(text) // 4

# Uncomment this for exact token counting (requires: pip install tiktoken)
# import tiktoken
# _enc = tiktoken.get_encoding("cl100k_base")
# def count_tokens_approx(text):
#     return len(_enc.encode(text))

def trim_output(text, max_lines=COMMAND_OUTPUT_MAX):
    lines = text.strip().splitlines()
    if len(lines) <= max_lines:
        return text.strip()
    half = max_lines // 2
    return "\n".join(
        lines[:half]
        + [f"\n... [{len(lines) - max_lines} lines truncated] ...\n"]
        + lines[-half:]
    )

def log_cycle(cycle_data):
    try:
        with open(CYCLE_LOG, "a") as f:
            f.write(json.dumps(cycle_data) + "\n")
    except Exception as e:
        log(f"Failed to write cycle log: {e}", "ERROR")


# =============================================================================
# STARTUP CHECKS
# =============================================================================

def verify_permissions():
    """
    Verify that all critical directories and files are readable/writable
    by the current process user. Catches the #1 cron failure: permission mismatch.
    """
    current_user = os.getuid()
    problems = []

    dirs_to_check = [
        os.path.join(WORKSPACE, d)
        for d in ["core", "memory", "archive", "workers", "logs"]
    ]
    files_to_check = [
        os.path.join(WORKSPACE, "memory", f)
        for f in ["STATE.md", "MEMORY.md", "scratchpad.md"]
    ] + [CYCLE_LOG, DAEMON_LOG]

    for d in dirs_to_check:
        if not os.path.isdir(d):
            problems.append(f"Directory missing: {d}")
        elif not os.access(d, os.R_OK | os.W_OK):
            problems.append(f"No read/write access: {d} (running as UID {current_user})")

    for f in files_to_check:
        if os.path.exists(f) and not os.access(f, os.R_OK | os.W_OK):
            problems.append(f"No read/write access: {f} (running as UID {current_user})")

    if problems:
        for p in problems:
            log(p, "FATAL")
        log("Fix permissions before running. See Section 1 bootstrap commands.", "FATAL")
        sys.exit(1)

    log(f"Permission check passed (UID {current_user}).")


def verify_environment():
    """
    Check that required environment variables are set.
    Catches the silent cron failure where .env is not sourced.
    """
    if not LLM_API_KEY:
        log("OPENCLAW_API_KEY is not set. Did you source .env in your crontab?", "FATAL")
        log("Fix: add '. /opt/openclaw/.env &&' before the python3 call in crontab.", "FATAL")
        sys.exit(1)

    if LLM_PROVIDER not in ("gemini", "openai"):
        log(f"OPENCLAW_LLM_PROVIDER='{LLM_PROVIDER}' is not recognized. Use 'gemini' or 'openai'.", "FATAL")
        sys.exit(1)

    log(f"Environment OK: provider={LLM_PROVIDER}, model={LLM_MODEL}")


# =============================================================================
# LOG ROTATION (Inline)
# =============================================================================

def rotate_log_if_needed(log_path, max_bytes):
    """
    If a log file exceeds max_bytes, rotate it:
    current → .1 (overwrite previous .1 if it exists).
    Keeps exactly 1 backup. For finer control, use the logrotate config in Section 7.
    """
    try:
        if os.path.exists(log_path) and os.path.getsize(log_path) > max_bytes:
            rotated = log_path + ".1"
            if os.path.exists(rotated):
                os.remove(rotated)
            os.rename(log_path, rotated)
            Path(log_path).touch()
            log(f"Rotated {log_path} ({max_bytes} bytes exceeded) → {rotated}")
    except Exception as e:
        log(f"Log rotation failed for {log_path}: {e}", "WARN")


# =============================================================================
# LOCKFILE (Prevent Overlapping Cycles + Stale Lock Recovery)
# =============================================================================

class LockFile:
    """
    PID-based lockfile with stale lock detection.

    Handles the case where a previous cycle was OOM-killed, segfaulted, or the
    VM rebooted — leaving a lockfile behind that blocks all future cycles forever.

    Detection: If the PID in the lockfile is no longer running, OR the lockfile
    is older than STALE_LOCK_SECONDS, we consider it stale and remove it.
    """
    def __init__(self, path):
        self.path = path
        self.fd = None

    def _is_pid_alive(self, pid):
        """Check if a process with this PID exists."""
        try:
            os.kill(pid, 0)  # Signal 0 = existence check, doesn't kill
            return True
        except ProcessLookupError:
            return False
        except PermissionError:
            return True  # PID exists but we can't signal it

    def _clean_stale_lock(self):
        """Remove the lockfile if its PID is dead or if it's too old."""
        if not os.path.exists(self.path):
            return

        try:
            lock_age = time.time() - os.path.getmtime(self.path)
            if lock_age > STALE_LOCK_SECONDS:
                log(f"Stale lockfile detected (age: {int(lock_age)}s). Removing.", "WARN")
                os.remove(self.path)
                return

            with open(self.path, "r") as f:
                old_pid = int(f.read().strip())

            if not self._is_pid_alive(old_pid):
                log(f"Stale lockfile detected (PID {old_pid} is dead). Removing.", "WARN")
                os.remove(self.path)
            else:
                log(f"Lockfile held by live PID {old_pid}. This cycle will exit.", "WARN")

        except (ValueError, FileNotFoundError, PermissionError) as e:
            log(f"Corrupt lockfile ({e}). Removing.", "WARN")
            try:
                os.remove(self.path)
            except FileNotFoundError:
                pass

    def acquire(self):
        self._clean_stale_lock()
        try:
            self.fd = open(self.path, "w")
            fcntl.flock(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.fd.write(str(os.getpid()))
            self.fd.flush()
            return True
        except (IOError, OSError):
            log("Another cycle is already running. Exiting.", "WARN")
            return False

    def release(self):
        if self.fd:
            try:
                fcntl.flock(self.fd, fcntl.LOCK_UN)
                self.fd.close()
                os.remove(self.path)
            except Exception:
                pass


# =============================================================================
# LLM API INTEGRATION (with timeout + retry)
# =============================================================================

def _call_llm_inner(prompt):
    """Raw LLM call. No timeout or retry — that's handled by the wrapper."""
    if LLM_PROVIDER == "gemini":
        return _call_gemini(prompt)
    elif LLM_PROVIDER == "openai":
        return _call_openai(prompt)
    return None


def call_llm(prompt):
    """
    Calls the LLM with:
    1. A hard timeout (LLM_CALL_TIMEOUT seconds) — if the API hangs, we kill it.
    2. Retry with exponential backoff (LLM_RETRY_ATTEMPTS times) — handles transient
       network blips, rate limits, and 500 errors.

    Returns the response text, or None if all attempts fail.
    """
    if not LLM_API_KEY:
        log("OPENCLAW_API_KEY not set. Cannot call LLM.", "FATAL")
        return None

    for attempt in range(1, LLM_RETRY_ATTEMPTS + 1):
        result = [None]
        error = [None]

        def _worker():
            try:
                result[0] = _call_llm_inner(prompt)
            except Exception as e:
                error[0] = e

        thread = Thread(target=_worker, daemon=True)
        thread.start()
        thread.join(timeout=LLM_CALL_TIMEOUT)

        if thread.is_alive():
            log(f"LLM call timed out after {LLM_CALL_TIMEOUT}s (attempt {attempt}/{LLM_RETRY_ATTEMPTS}).", "ERROR")
        elif error[0]:
            log(f"LLM call raised exception (attempt {attempt}/{LLM_RETRY_ATTEMPTS}): {error[0]}", "ERROR")
        elif result[0]:
            if attempt > 1:
                log(f"LLM call succeeded on attempt {attempt}.")
            return result[0]
        else:
            log(f"LLM returned empty response (attempt {attempt}/{LLM_RETRY_ATTEMPTS}).", "WARN")

        if attempt < LLM_RETRY_ATTEMPTS:
            wait = LLM_RETRY_BACKOFF * (2 ** (attempt - 1))
            log(f"Retrying in {wait}s...")
            time.sleep(wait)

    log("All LLM retry attempts exhausted. Cycle will abort.", "ERROR")
    return None


def _call_gemini(prompt):
    """Google Gemini API via the google-genai SDK."""
    from google import genai
    client = genai.Client(api_key=LLM_API_KEY)
    response = client.models.generate_content(
        model=LLM_MODEL,
        contents=prompt,
    )
    return response.text


def _call_openai(prompt):
    """OpenAI-compatible API (works with OpenAI, OpenRouter, local models)."""
    from openai import OpenAI
    base_url = os.environ.get("OPENCLAW_API_BASE", "https://api.openai.com/v1")
    client = OpenAI(api_key=LLM_API_KEY, base_url=base_url)
    response = client.chat.completions.create(
        model=LLM_MODEL,
        messages=[{"role": "user", "content": prompt}],
        max_tokens=4096,
        temperature=0.3,
    )
    return response.choices[0].message.content


# =============================================================================
# COMMAND EXECUTION (with process-group kill for zombie prevention)
# =============================================================================

def execute_bash(command):
    """
    Execute a bash command with timeout, output cap, and process-group cleanup.

    Uses start_new_session=True so the command runs in its own process group.
    On timeout, we kill the entire process group — this catches child processes
    that would otherwise become zombies.
    """
    log(f"EXEC: {command.strip()}")
    try:
        proc = subprocess.Popen(
            command,
            shell=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            cwd=WORKSPACE,
            start_new_session=True,
        )
        try:
            stdout, stderr = proc.communicate(timeout=60)
            output = stdout + stderr
            return trim_output(output)
        except subprocess.TimeoutExpired:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
            proc.wait()
            return "ERROR: Command timed out after 60 seconds. Process group killed."
    except Exception as e:
        return f"ERROR: Execution failed — {str(e)}"


def execute_worker(script_path):
    """
    Execute a worker script with timeout, output cap, and process-group cleanup.
    Same zombie-prevention logic as execute_bash.
    """
    log(f"WORKER: Executing {script_path}")
    try:
        if script_path.endswith(".py"):
            cmd = [sys.executable, script_path]
        else:
            cmd = ["bash", script_path]

        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            cwd=WORKSPACE,
            start_new_session=True,
        )
        try:
            stdout, stderr = proc.communicate(timeout=WORKER_TIMEOUT)
            output = stdout + stderr
            return trim_output(output)
        except subprocess.TimeoutExpired:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
            proc.wait()
            return f"ERROR: Worker {script_path} timed out after {WORKER_TIMEOUT}s. Process group killed."
    except Exception as e:
        return f"ERROR: Worker execution failed — {str(e)}"


# =============================================================================
# COMPACTION
# =============================================================================

def run_compaction(context, current_tokens):
    """
    Emergency context reduction. Backs up current state, then asks the LLM
    to produce a compacted version of MEMORY.md.
    """
    log(f"COMPACTION triggered at {current_tokens} tokens.", "WARN")

    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    backup_dir = os.path.join(WORKSPACE, "archive", f"compaction_{ts}")
    os.makedirs(backup_dir, exist_ok=True)
    for fname in ["STATE.md", "MEMORY.md", "scratchpad.md"]:
        src = os.path.join(WORKSPACE, "memory", fname)
        if os.path.exists(src):
            shutil.copy2(src, os.path.join(backup_dir, fname))
    log(f"Pre-compaction backup saved to {backup_dir}")

    compaction_prompt = f"""{context}

SYSTEM DIRECTIVE — COMPACTION MODE:
You are over your token budget. You must produce a compacted version of MEMORY.md.

Rules:
1. Preserve ALL entries from the Action Ledger in STATE.md exactly as-is.
2. In MEMORY.md, convert any detailed notes into 1-line pointer summaries.
3. Remove any duplicated information between MEMORY.md and STATE.md.
4. Do NOT remove any file path references — these are your external memory.
5. Output ONLY the new MEMORY.md content. No preamble, no explanation.
"""
    new_memory = call_llm(compaction_prompt)

    if new_memory and len(new_memory.strip()) > 50:
        write_file(os.path.join(WORKSPACE, "memory", "MEMORY.md"), new_memory.strip())
        write_file(os.path.join(WORKSPACE, "memory", "scratchpad.md"), "")
        append_file(
            os.path.join(WORKSPACE, "archive", "compaction_log.md"),
            f"\n## Compaction at {ts}\n- Tokens before: {current_tokens}\n"
            f"- Backup: {backup_dir}\n- MEMORY.md rewritten, scratchpad cleared.\n"
        )
        log("Compaction complete. Cycle ends here — next cycle starts fresh.")
    else:
        log("Compaction LLM returned empty/invalid response. Skipping.", "ERROR")
        write_file(os.path.join(WORKSPACE, "memory", "scratchpad.md"), "")


# =============================================================================
# SCRATCHPAD MAINTENANCE
# =============================================================================

def enforce_scratchpad_limit():
    """Trim scratchpad if it exceeds max lines, keeping the most recent entries."""
    sp_path = os.path.join(WORKSPACE, "memory", "scratchpad.md")
    content = read_file(sp_path)
    lines = content.splitlines()
    if len(lines) > SCRATCHPAD_MAX_LINES:
        trimmed = lines[-SCRATCHPAD_MAX_LINES:]
        write_file(sp_path, f"[Scratchpad trimmed — oldest entries archived]\n" + "\n".join(trimmed))
        log(f"Scratchpad trimmed from {len(lines)} to {SCRATCHPAD_MAX_LINES} lines.")


# =============================================================================
# RESPONSE PARSING
# =============================================================================

def parse_and_execute(response):
    """
    Parse the LLM response for ```bash```, ```python```, ```bash_worker```,
    ```telegram```, and ```state``` blocks. Execute them in order.
    Returns True if a state block was found.
    """
    scratchpad_path = os.path.join(WORKSPACE, "memory", "scratchpad.md")
    state_updated = False

    bash_blocks = re.findall(r'```bash\n(.*?)\n```', response, re.DOTALL)
    for i, cmd in enumerate(bash_blocks[:3]):
        output = execute_bash(cmd)
        append_file(scratchpad_path, f"\n---\n[Bash #{i+1} Result]:\n{output}\n")

    python_blocks = re.findall(r'```python\n(.*?)\n```', response, re.DOTALL)
    for i, script in enumerate(python_blocks):
        script_name = f"worker_{datetime.now().strftime('%Y%m%d_%H%M%S')}_{i}.py"
        script_path = os.path.join(WORKSPACE, "workers", script_name)
        write_file(script_path, script)
        output = execute_worker(script_path)
        append_file(scratchpad_path, f"\n---\n[Worker {script_name} Result]:\n{output}\n")

    bash_worker_blocks = re.findall(r'```bash_worker\n(.*?)\n```', response, re.DOTALL)
    for i, script in enumerate(bash_worker_blocks):
        script_name = f"worker_{datetime.now().strftime('%Y%m%d_%H%M%S')}_{i}.sh"
        script_path = os.path.join(WORKSPACE, "workers", script_name)
        write_file(script_path, script)
        output = execute_worker(script_path)
        append_file(scratchpad_path, f"\n---\n[Worker {script_name} Result]:\n{output}\n")

    telegram_blocks = re.findall(r'```telegram\n(.*?)\n```', response, re.DOTALL)
    for i, msg in enumerate(telegram_blocks[:3]):
        if send_telegram(msg.strip()):
            append_file(scratchpad_path, f"\n---\n[Telegram #{i+1} sent at {datetime.now(timezone.utc).isoformat()}]\n")

    state_blocks = re.findall(r'```state\n(.*?)\n```', response, re.DOTALL)
    if state_blocks:
        new_state = state_blocks[-1].strip()
        if len(new_state) > 50:
            write_file(os.path.join(WORKSPACE, "memory", "STATE.md"), new_state)
            state_updated = True
            log("STATE.md updated.")
        else:
            log("State block too short — likely malformed. Skipping update.", "WARN")
    else:
        log("No ```state``` block in LLM response — cycle may be incomplete.", "WARN")

    return state_updated


# =============================================================================
# MAIN CYCLE
# =============================================================================

def run_cycle():
    cycle_start = time.time()
    cycle_record = {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "status": "started",
        "tokens": 0,
        "actions": [],
        "errors": [],
    }

    log("=" * 60)
    log("OpenClaw Cycle Starting")

    # --- 0. Startup checks ---
    verify_permissions()
    verify_environment()

    # --- 0b. Rotate logs if they've grown too large ---
    rotate_log_if_needed(DAEMON_LOG, DAEMON_LOG_MAX_BYTES)
    rotate_log_if_needed(CYCLE_LOG, CYCLE_LOG_MAX_BYTES)

    # --- 1. Enforce scratchpad size before assembling context ---
    enforce_scratchpad_limit()

    # --- 2. Assemble Context ---
    context_parts = []
    files_to_load = [
        "core/SOUL.md",
        "core/USER.md",
        "memory/STATE.md",
        "memory/MEMORY.md",
        "memory/scratchpad.md",
    ]
    for f in files_to_load:
        content = read_file(os.path.join(WORKSPACE, f))
        if content.strip():
            context_parts.append(f"--- {f} ---\n{content}")

    context = "\n\n".join(context_parts)
    current_tokens = count_tokens_approx(context)
    cycle_record["tokens"] = current_tokens
    log(f"Context assembled: ~{current_tokens} tokens")

    # --- 3. Token Check → Compaction if needed ---
    if current_tokens > TOKEN_LIMIT:
        run_compaction(context, current_tokens)
        cycle_record["status"] = "compacted"
        cycle_record["duration_s"] = round(time.time() - cycle_start, 2)
        log_cycle(cycle_record)
        return

    # --- 4. Call LLM (with timeout + retry) ---
    prompt = (
        f"{context}\n\n"
        f"SYSTEM: Current UTC time is {datetime.now(timezone.utc).isoformat()}. "
        f"Context size: ~{current_tokens} tokens (limit: {TOKEN_LIMIT}). "
        f"Execute your next cycle per SOUL.md instructions."
    )

    response = call_llm(prompt)
    if not response:
        cycle_record["status"] = "llm_failure"
        cycle_record["errors"].append("LLM returned None after all retries")
        log_cycle(cycle_record)
        log("LLM call returned nothing after all retries. Cycle aborted.", "ERROR")
        return

    log(f"LLM responded with {len(response)} characters.")

    # --- 5. Parse and Execute ---
    state_updated = parse_and_execute(response)
    cycle_record["status"] = "completed" if state_updated else "completed_no_state"

    # --- 6. Finalize ---
    cycle_record["duration_s"] = round(time.time() - cycle_start, 2)
    log_cycle(cycle_record)
    log(f"Cycle complete in {cycle_record['duration_s']}s. State updated: {state_updated}")


# =============================================================================
# ENTRY POINT
# =============================================================================

if __name__ == "__main__":
    lock = LockFile(LOCKFILE)
    if not lock.acquire():
        sys.exit(0)
    try:
        run_cycle()
    except Exception as e:
        log(f"UNHANDLED EXCEPTION: {e}", "FATAL")
        import traceback
        log(traceback.format_exc(), "FATAL")
    finally:
        lock.release()
