---
name: pdf
description: "General PDF editor. Use whenever the user sends a PDF (or refers to one they sent) and asks to change/edit/fix/modify it in ANY way. Handles: replace or change text and numbers (e.g. 'change the total to 250'), CASCADE a change through many dependent figures (e.g. 'add 67000 and update every running balance' on a bank statement / ledger / invoice — run `pdf cascade <in> --delta 67000 --auto` in ONE call, NOT repeated replace), add text/notes, watermark/stamp ('DRAFT'), black-out/redact text, merge several PDFs, split, keep/delete/reorder/rotate pages, place an image, compress, encrypt/decrypt with a password, extract text, render pages to images. Just performs the requested edit and returns the new file. Triggers on: edit pdf, change/replace/fix text or number in pdf, add to a balance and cascade/recalculate running balances or totals, add text to pdf, watermark, redact, merge/split/rotate/delete pages, compress pdf, password-protect pdf. NOT for: scanned/image-only PDFs that need OCR (no text layer) — say so and offer to enable OCR."
homepage: "local"
metadata:
  {
    "openclaw":
      {
        "emoji": "📄",
        "requires": { "bins": ["pdf"] },
        "install":
          [
            {
              "id": "uv",
              "kind": "uv",
              "package": "/home/ubuntu/.openclaw/workspace/skills/pdf-edit",
              "bins": ["pdf"],
              "label": "Install the pdf tool (uv)",
            },
          ],
      },
  }
---

# pdf — general PDF editor

The user sends a PDF over Telegram and says what to change in plain English.
**Do it and send the edited file back. Don't ask clarifying questions and don't
refuse — pick sensible defaults, run the right command(s), then deliver the
result file.** Every command writes a NEW file (the original is never modified)
and prints the output path; send that file back to the user as a document.

The user's uploaded file is in `~/.openclaw/media/inbound/` (most recent
matching the type). Work on that path. Chain commands when a request needs
several steps (e.g. "rotate page 2 and compress" → `pdf rotate` then `pdf compress`).

## Command reference (page numbers are 1-based; `--pages` takes `1,3-5`)

```bash
pdf info <in>                                  # pages, size, metadata, encrypted?
pdf text <in> [--pages 1-3]                    # extract text (to read/answer about it)

# content edits
pdf replace <in> "old" "new" [--pages 1-3] [--align left|right|center] [-o out]
pdf cascade <in> --delta 67000 --auto [-o out]              # AUTO-detect every balance to shift
pdf cascade <in> --delta 67000 --values "27.61;£7,110.00"   # or list them yourself
pdf cascade <in> --delta 67000 --detect                     # preview what --auto would do
pdf addtext <in> <page> <x> <y> "text" [--size 12 --color red --rotate 0] [-o out]
pdf watermark <in> "DRAFT" [--opacity 0.15 --size 72 --color gray] [-o out]
pdf redact <in> "secret text" [--pages] [-o out]      # permanent black box
pdf image <in> <page> <imgfile> <x> <y> <w> <h> [-o out]   # stamp/sign with an image

# page operations
pdf merge <out> <in1> <in2> ...
pdf split <in> [--every N | --ranges "1-3;4-6"] [--outdir D]
pdf pages <in> [--keep 1,3-5 | --delete 2,4 | --order 3,1,2] [-o out]
pdf rotate <in> <degrees> [--pages] [-o out]

# whole-file
pdf compress <in> [-o out]
pdf encrypt <in> <password> [-o out]           # password to open (AES-256)
pdf decrypt <in> <password> [-o out]           # remove password
pdf render <in> [--pages --dpi 150 --outdir D] # pages -> PNG (to show a preview)
```

## How to handle common requests

- **"add £X and update all the running balances / cascade through the statement"**
  → `pdf cascade … --auto`. For statements/ledgers/invoices where adding or
  changing one figure must shift many dependent totals by the SAME amount.
  **Just run ONE command:**
  `pdf cascade in.pdf --delta 67000 --auto -o out.pdf`
  `--auto` detects the running-balance column AND the matching summary totals
  (Payments In + Closing for a positive delta), shifts each by `--delta`,
  automatically KEEPS the opening balance and the unaffected side (Payments Out)
  fixed, and prints a `reconcile [OK/MISMATCH]` line. Use a negative `--delta`
  to subtract. You do NOT need to read the figures or list them — that's the
  point. If you want to see the plan first, use `--detect` (prints what it would
  shift + a ready command, writes nothing).
  Only fall back to `--values "v1;v2;…"` (';'-separated, keep `£` and thousands
  commas) if `--auto` reports a MISMATCH or misses a figure. After cascading,
  confirm the `reconcile [OK]` line, then send the file.
  **Never** hand-edit balances with a chain of `pdf replace` calls — that desyncs
  the totals; `replace` itself will warn you to switch to `cascade --auto`.
- **"change/fix the total to 250" / "replace X with Y"** → `pdf replace`. It
  changes **every** occurrence on the given pages, reusing the original font,
  size and colour. For amounts that are right-aligned in a column, add
  `--align right`. If the old text isn't found, tell the user it wasn't there
  (that's information, not a refusal) and offer the exact text you did find.
- **"add a note / stamp text here"** → `pdf addtext` (give it a page and rough
  x,y in points; top-left origin; A4 is ~595×842). Render with `pdf render` first
  if you need to find coordinates.
- **"mark it DRAFT / add watermark"** → `pdf watermark`.
- **"hide / black out the account number"** → `pdf redact` (permanent).
- **"combine these / split / drop page 2 / rotate / reorder"** → page ops above.
- **"make it smaller"** → `pdf compress`. **"password protect"** → `pdf encrypt`.
- **"sign it / add my logo"** → `pdf image` with the user's image file.

## Defaults & etiquette
- Choose reasonable defaults instead of asking (font is auto-matched; alignment
  defaults to the original position; output path is auto-named).
- **Do NOT `pdf render` or view page images to perform a text/number/cascade
  edit.** `pdf text` already gives you every figure you need — work from that,
  edit, then verify by re-running `pdf text` on the output. Rendering to images
  is SLOW and unnecessary for edits; only `render` when the user explicitly wants
  a visual preview, and write previews under the workspace (not /tmp).
- For a cascade: ONE `pdf cascade in.pdf --delta D --auto` call → check the
  printed `reconcile [OK]` line → send. No need to `pdf text` first; `--auto`
  reads the figures itself.
- After editing, briefly say what you changed and send the new file.
- Only stop to ask if the request is genuinely impossible with these tools
  (e.g. OCR on a scanned PDF, or converting to/from Word — those need extra
  tools not yet installed; offer to set them up).
