---
name: code-auditor
description: "Code review, security audit, and quality analysis. Use when: (1) reviewing code for bugs or security issues, (2) auditing a codebase for OWASP vulnerabilities, (3) checking code quality metrics, (4) reviewing pull requests or diffs. Triggers on: review, audit, security, vulnerability, code quality, lint, OWASP, CVE."
---

# Code Auditor

Systematic code review with security focus.

## Workflow

1. **Scope** — Identify files/modules to audit and focus areas
2. **Static analysis** — Read code, check for patterns
3. **Security check** — OWASP Top 10 scan
4. **Report** — Structured findings with severity ratings

## Security Checklist

Check for these categories (OWASP Top 10 2021):
- **A01 Broken Access Control** — Missing auth checks, IDOR, path traversal
- **A02 Cryptographic Failures** — Hardcoded secrets, weak hashing, plaintext storage
- **A03 Injection** — SQL injection, command injection, XSS, template injection
- **A04 Insecure Design** — Missing rate limits, no input validation at boundaries
- **A05 Security Misconfiguration** — Debug mode in prod, default credentials, verbose errors
- **A07 Auth Failures** — Weak passwords, missing MFA, session fixation
- **A08 Data Integrity** — Deserialization, unsigned updates
- **A09 Logging Failures** — Missing audit logs, logging secrets
- **A10 SSRF** — Unvalidated URLs in server-side requests

## Report Format

```markdown
## Finding: [Title]
- **Severity**: Critical / High / Medium / Low / Info
- **Location**: file:line
- **Description**: What the issue is
- **Impact**: What could go wrong
- **Fix**: Specific code change needed
```

## Pipeline Template

Use `pipeline_from_template(template_id="code-review-fix")` for review-then-fix workflow.
