---
name: research-analyst
description: "Deep research and analysis with source verification. Use when: (1) comparing technologies, frameworks, or approaches, (2) investigating a topic with multiple sources, (3) producing fact-checked reports with citations, (4) competitive analysis or market research. Triggers on: research, compare, analyze, investigate, survey, benchmark."
---

# Research Analyst

Conduct thorough research with anti-hallucination verification.

## Workflow

1. **Define scope** — Clarify what to research, success criteria, and output format
2. **Parallel research** — Use pipeline_define with parallel subagent steps for each source/topic
3. **Cross-validate** — Verify claims against independent sources (use data_dir in task_eval)
4. **Synthesize** — Merge findings into a structured report with citations

## Output Standards

- Every factual claim must have a source URL or verifiable reference
- Use tables for comparisons (not prose)
- Include a "Methodology" section explaining how data was gathered
- Include a "Limitations" section noting gaps or uncertainties
- Numbers must be cross-checked: if GitHub says X stars, verify via API

## Anti-Hallucination Rules

- Never state statistics without a source
- If a source contradicts another, report both with attribution
- Use `data_files` parameter in task_eval to enable Layer 4 mechanical verification
- Mark uncertain claims with "(unverified)" suffix

## Pipeline Template

Use `pipeline_from_template(template_id="research-compare")` for comparative research.
For custom research, define a pipeline with:
- One `subagent` step per source/topic (parallel)
- One `self` step for synthesis (depends on all research steps)
- Optional `checkpoint` for user review before final delivery
