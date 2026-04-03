# Skill: GitHub Analytics & Interaction

## Purpose
Analyze GitHub activity across organizations: repos, branches, commits, committers, issues, reviews, and PRs. Generate team performance reports and monitor repository health.

## Prerequisites
- `gh` CLI authenticated (check: `gh auth status`)
- For private orgs requiring a separate token, set `GH_ALT_TOKEN` in environment
- Python 3.x with `urllib` (stdlib — no extra deps)

## Key Concepts

### API Strategy (CRITICAL — learned the hard way)
GitHub has two APIs. **They give different results.**

| Method | Good for | Bad for |
|--------|----------|---------|
| **Search API** (`/search/issues`, `/search/commits`) | Fast discovery across orgs, finding which repos have activity | Accurate counts (total_count lies), private repo coverage, some users return 422 |
| **REST API** (`/repos/{owner}/{repo}/pulls`, `/issues`, etc.) | Exact counts, works for all users, reliable pagination | Expensive (1 call per resource), requires knowing which repos to check |

**Rule: Search API for discovery, REST API for truth.** Never trust Search API `total_count` as final answer.

### Authentication
Different orgs may require different tokens. Map org → token:
```python
TOKENS = {
    "default": "gh_auth_token",       # from: gh auth token
    "OrgName": "ghp_separate_token",  # if org needs different auth
}
def token_for(org):
    return TOKENS.get(org, TOKENS["default"])
```

### Rate Limits
- **Search API**: 30 requests/min. Sleep 2.1s between calls.
- **REST API (core)**: 5000 requests/hr. Sleep 0.8s between calls.
- Always check `X-RateLimit-Remaining` header. If < 10, sleep until `X-RateLimit-Reset`.

---

## Task Templates

### 1. Discover Engineer Activity (which orgs/repos)
**When:** Starting fresh analysis for an engineer.
**Method:** Search API across all known orgs.

```python
# For each org, check if engineer has any commits/PRs/issues
for org in ALL_ORGS:
    token = token_for(org)
    # Commits
    commits = search_count("/search/commits", token,
        f"author:{engineer} org:{org} committer-date:{start}..{end}")
    # PRs
    prs = search_count("/search/issues", token,
        f"type:pr author:{engineer} org:{org} created:{start}..{end}")
    # Issues
    issues = search_count("/search/issues", token,
        f"type:issue author:{engineer} org:{org} created:{start}..{end}")
```

**Gotcha:** If search returns 422 for a user, that user has search restrictions. Fall back to REST API per-repo scan.

### 2. Count Commits (accurate)
**Method:** Clone repos (bare, blobless) and use `git log --all`.

```bash
git clone --bare --filter=blob:none https://token@github.com/org/repo.git /tmp/clone
git --git-dir /tmp/clone log --all --author="{engineer}" \
    --after="{start}" --before="{end}" --format=%H
```

**Why git-log:** Search API only indexes default branch. `git log --all` catches feature branches too. Deduplicate by SHA to avoid double-counting merges.

### 3. Count PRs (accurate)
**Method:** REST API per-repo.

```python
# GET /repos/{owner}/{repo}/issues?creator={user}&state=all&since={start}
# Items with "pull_request" key are PRs, others are issues
items = api_get_all(f"/repos/{owner}/{repo}/issues",
    {"creator": engineer, "state": "all", "since": f"{start}T00:00:00Z"})
prs = [i for i in items if "pull_request" in i]
issues = [i for i in items if "pull_request" not in i]
```

**Why this works:** The `/issues` endpoint returns BOTH issues and PRs. Filter by `pull_request` key. The `creator` param is server-side filtered — efficient.

### 4. Count Reviews (accurate — MOST MISSED METRIC)
**Method:** REST API — must check each PR individually.

```python
# For each PR in the repo:
pulls = api_get_all(f"/repos/{owner}/{repo}/pulls", {"state": "all"})
for pr in pulls:
    reviews = api_get_all(f"/repos/{owner}/{repo}/pulls/{pr['number']}/reviews")
    my_reviews = [r for r in reviews if r["user"]["login"] == engineer]
```

**WARNING:** This is the most expensive operation. For a repo with 500 PRs, that's 501 API calls (1 to list + 500 for reviews). Optimize:
- Only check PRs created within your date range (plus buffer)
- Cache PR lists per-repo if scanning multiple engineers
- Skip repos where engineer has no known activity (unless doing full discovery)

**Why reviews are undercounted by Search API:** The search query `reviewed-by:{user} updated:{range}` only finds PRs updated in the range, not all PRs the user reviewed. REST API gives the actual review records with timestamps.

### 5. Count Comments
**Method:** REST API per-repo.

```python
comments = api_get_all(f"/repos/{owner}/{repo}/issues/comments",
    {"since": f"{start}T00:00:00Z"})
my_comments = [c for c in comments if c["user"]["login"] == engineer]
```

### 6. Generate Team Report
**When:** User requests performance report.
**Steps:**
1. Run Template 1 for all engineers → discover active orgs
2. Run Template 2 for commits (git-log on cloned repos)
3. Run Templates 3-5 for PRs/issues/reviews/comments (REST API)
4. Aggregate monthly, compute totals
5. Format table and deliver via Telegram or file

**Output format:**
```
# Engineer   Commits  PRs  Reviews  Issues  Comments  Repos
1 staaason     2162   302      5      23       14       41
```

### 7. Anomaly Detection
After collection, flag:
- **PRS_MISSING**: commits > 50 but prs == 0 (pushing without PRs?)
- **REVIEWS_LOW**: active reviewer (comments > 20) but reviews < 5 (Search API failed?)
- **NO_ISSUES**: engineer in 5+ repos but 0 issues (search scope too narrow?)

For any flagged engineer, re-run with REST API to verify.

---

## Pagination Helper (reusable)

```python
def api_get_all(url, token, params=None):
    """Paginated GitHub REST API GET. Returns all items."""
    items = []
    p = {"per_page": "100"}
    if params:
        p.update(params)
    full_url = url + "?" + urllib.parse.urlencode(p)

    while full_url:
        req = urllib.request.Request(full_url)
        req.add_header("Authorization", f"Bearer {token}")
        req.add_header("Accept", "application/vnd.github.v3+json")
        time.sleep(0.8)
        try:
            resp = urllib.request.urlopen(req, timeout=30)
            data = json.loads(resp.read().decode())
            remaining = int(resp.headers.get("X-RateLimit-Remaining", "999"))
            if remaining < 10:
                reset = int(resp.headers.get("X-RateLimit-Reset", "0"))
                wait = max(reset - time.time() + 2, 5)
                time.sleep(wait)
            if not isinstance(data, list):
                break
            items.extend(data)
            # Follow pagination
            link = resp.headers.get("Link", "")
            full_url = None
            if 'rel="next"' in link:
                for part in link.split(","):
                    if 'rel="next"' in part:
                        full_url = part.split("<")[1].split(">")[0]
        except urllib.error.HTTPError as e:
            if e.code in (404, 409, 422, 451):
                break
            if e.code == 403:  # rate limit
                reset = int(e.headers.get("X-RateLimit-Reset", str(int(time.time()) + 60)))
                time.sleep(max(reset - time.time() + 2, 10))
            else:
                break
    return items
```

## Search Count Helper (reusable)

```python
def search_count(endpoint, token, q):
    """GitHub Search API — returns total_count (APPROXIMATE, not exact)."""
    url = f"https://api.github.com{endpoint}?" + urllib.parse.urlencode({"q": q, "per_page": 1})
    req = urllib.request.Request(url)
    req.add_header("Authorization", f"Bearer {token}")
    req.add_header("Accept", "application/vnd.github.v3+json")
    time.sleep(2.1)  # search rate limit
    try:
        resp = urllib.request.urlopen(req, timeout=30)
        data = json.loads(resp.read().decode())
        return data.get("total_count", 0)
    except:
        return 0
```

---

## Operational Notes

- **Store results** as JSON in `/opt/openclaw/archive/github/` with timestamp
- **Cache cloned repos** in `/tmp/gh-clones/` — reuse across engineers
- **Cache PR lists** per-repo when scanning multiple engineers for reviews
- **Estimated time** for full team scan (10 engineers, 400 repos): ~45-90 min (mostly reviews)
- **For partial updates**: only re-scan the current month, keep previous months cached
- **Always use ISO dates** in queries: `2025-04-01..2026-04-01`
