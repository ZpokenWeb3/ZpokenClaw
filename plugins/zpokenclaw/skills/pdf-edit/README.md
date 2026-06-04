# pdfedit

Fully-local, font-preserving number/text editor for **born-digital** PDFs, plus
an optional arithmetic cascade. Built to the implementation brief
`pdf-edit-agent-plan.md`. Replaces the cloud-based `nano-pdf` skill.

## Why this exists

Editing a number in a PDF naïvely either uploads it to a cloud model (not
private) or repaints the page and destroys the font. `pdfedit` stays offline and
reuses the original typeface via **redact-and-reinsert**.

## Install

```bash
uv tool install /home/ubuntu/.openclaw/workspace/skills/pdf-edit   # exposes `pdfedit`
# requires poppler-utils for `pdffonts`:  sudo apt-get install poppler-utils
```

## Commands (page numbers are 1-based; all output JSON)

| Command | Purpose |
|---|---|
| `pdfedit inspect <file> <page> "<text>"` | read-only: locate text, report font/coverage |
| `pdfedit edit <file> <page> "<old>" "<new>" [--align right\|left\|center] [--match N] [--out P] [--allow-fallback]` | redact + coverage-gated reinsert |
| `pdfedit verify <orig> <edited> <page> [--expect "<new>"]` | prove the edit; render before/after PNGs |
| `pdfedit model <file>` | extract numbers + structure |
| `pdfedit reconcile <file>` | trust gate: does the math check out? |
| `pdfedit propagate <file> "<target>" <new-value> [--out P]` | cascade an edit through the verified graph |

## Safety design (each refusal is intended)

- **Coverage Gate** — never insert a character the chosen font lacks (no silent
  substitution / tofu). `--allow-fallback` opts into a `degraded` standard font.
- **Round-trip check** — a font is accepted only if its inserted text is
  re-extractable, so `verify` can prove correctness.
- **Refuse on ambiguity** — 0 or >1 matches are refused (use `--match N`).
- **Reconcile trust gate** — cascade only when the document's own arithmetic
  reproduces exactly, with an explicit/standard tax rate (mixed rates refuse).
- **Never overwrites the source**; emits a JSON changeset.

## Fidelity caveat

Visually faithful, **not** byte-identical kerning — PyMuPDF re-lays inserted text
(brief §3.2). Family, size, colour and right-aligned position are preserved.

## Verified environment notes

- Pin **Python 3.12** (PyMuPDF/pikepdf wheels lag newer CPython).
- On PyMuPDF 1.27, `extract_font` + `insert_text` does not carry a usable
  ToUnicode even for the original embedded subset, so the reliable faithful path
  is a **full system font of the same family** (`font_source: "system"`), not the
  raw embedded subset. This preserves the typeface and keeps the text
  extractable/verifiable. `pikepdf` is intentionally not used for text edits
  (brief §3.7).

## Tests

```bash
uv run --extra fixtures pytest -q   # 11 tests mapping to brief §9.1–9.7
```
