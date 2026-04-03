---
name: data-collector
description: "Structured data collection from APIs and web sources with validation. Use when: (1) gathering data from GitHub, npm, or other APIs, (2) scraping structured information from websites, (3) building datasets or reports from multiple sources, (4) collecting metrics or statistics. Triggers on: collect, gather, scrape, fetch data, API data, dataset, metrics, statistics."
---

# Data Collector

Collect structured data with checkpointing and verification.

## Workflow

1. **Define schema** — What fields to collect, from which sources
2. **Pipeline setup** — Use pipeline_define with one step per source/entity
3. **Collection** — Each step saves its output as JSON
4. **Verification** — task_eval with data_dir for Layer 4 cross-validation
5. **Delivery** — Structured JSON or formatted table

## Critical Rules

- **NEVER** collect data in a sequential loop within a single exec command
  - The before_tool_call hook will block sequential API loops
  - Use pipeline_define with parallel steps instead
- **ALWAYS** checkpoint results to files after each entity
  - Write intermediate results to JSON files
  - This enables crash recovery and prevents data loss
- **ALWAYS** use data_dir/data_files in task_eval for verification
  - Layer 4 reads your output files from disk
  - It cross-checks sample values against independent sources
  - It detects anomalies (zeros, impossible values, outliers)

## Output Format

Save data as JSON files in the workspace:
```json
{
  "status": "complete",
  "data": {
    "items": [...],
    "metadata": {
      "source": "gh api",
      "collected_at": "2026-04-03T12:00:00Z",
      "count": 42
    }
  },
  "timestamp": "2026-04-03T12:00:00Z"
}
```

## Pipeline Pattern

For collecting data about N entities:
```
pipeline_define(steps=[
  {id: "entity-1", task: "Collect data for X", mode: "subagent", ...},
  {id: "entity-2", task: "Collect data for Y", mode: "subagent", ...},
  {id: "merge", task: "Merge all data", mode: "self", dependsOn: ["entity-1", "entity-2"]}
])
```
