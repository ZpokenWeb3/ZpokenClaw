"""`pdfedit edit` — the core redact-and-reinsert (§6.2).

Workflow (each step refuses rather than guesses):
  1. locate the span (refuse on 0 / >1 matches unless --match disambiguates)
  2. acquire a font that passes the Coverage Gate AND round-trips (fonts.acquire)
  3. redact the old span (truly removes the text, not just covers it)
  4. re-insert with matched size/color/style; numbers right-aligned to the
     original bbox to preserve column alignment (kerning is NOT preserved — §3.2)
  5. save to a NEW file (never the source, C4) + a JSON changeset
"""
from __future__ import annotations

import json
import os
from collections import Counter

import fitz

from . import fonts
from .inspect import find_matches, color_int_to_rgb


def _bg_color(page: fitz.Page, rect: fitz.Rect) -> tuple[float, float, float]:
    """Sample the dominant colour in a band around the span -> redaction fill.
    Defaults to white if sampling fails."""
    try:
        clip = fitz.Rect(rect.x0 - 2, rect.y0 - 2, rect.x1 + 2, rect.y1 + 2)
        pix = page.get_pixmap(clip=clip, alpha=False)
        counts = Counter()
        for y in range(pix.height):
            for x in range(pix.width):
                counts[pix.pixel(x, y)] += 1
        (r, g, b), _ = counts.most_common(1)[0]
        return (r / 255.0, g / 255.0, b / 255.0)
    except Exception:
        return (1.0, 1.0, 1.0)


def _default_out(path: str) -> str:
    stem, ext = os.path.splitext(path)
    return f"{stem}.edited{ext}"


def edit(path, page_no, old, new, align="right", out=None, match=None,
         allow_fallback=False):
    """page_no is 1-based. `match` (1-based) disambiguates multiple hits.
    Returns a changeset dict. Raises on refusal conditions (C5)."""
    out = out or _default_out(path)
    if os.path.abspath(out) == os.path.abspath(path):
        raise ValueError("refusing to overwrite the source file (C4); choose --out")

    doc = fitz.open(path)
    if page_no < 1 or page_no > doc.page_count:
        raise ValueError(f"page {page_no} out of range (1..{doc.page_count})")
    page = doc[page_no - 1]

    matches = find_matches(page, old)
    if len(matches) == 0:
        raise ValueError(f"0 matches for {old!r} on page {page_no}; nothing to edit")
    if len(matches) > 1 and match is None:
        coords = "; ".join(f"#{i+1} at {m['rect']}" for i, m in enumerate(matches))
        raise ValueError(
            f"{len(matches)} matches for {old!r} on page {page_no} — refusing to "
            f"edit blind. Re-run with --match N (1-based). Matches: {coords}")
    m = matches[(match - 1) if match else 0]
    if match and not (1 <= match <= len(matches)):
        raise ValueError(f"--match {match} out of range (1..{len(matches)})")
    span = m["span"]
    if span is None:
        raise ValueError("matched a region with no recoverable text span; refusing")
    rect = m["_rect"]

    # Detect barcodes on the live page BEFORE we mutate/close the doc.
    from .cascade.model import _detect_barcode
    barcode_present = _detect_barcode(page)

    # 2. Coverage Gate + round-trip-verified font acquisition.
    choice = fonts.acquire(doc, page, span, new, allow_fallback=allow_fallback)

    size = span["size"]
    rgb = color_int_to_rgb(span.get("color", 0))
    origin_y = span["origin"][1]
    bg = _bg_color(page, rect)

    # 3. Redact (removes underlying text).
    page.add_redact_annot(rect, fill=bg)
    page.apply_redactions()

    # 4. Re-insert.
    f = fitz.Font(fontfile=choice.fontfile)
    width = f.text_length(new, fontsize=size)
    if align == "right":
        x = rect.x1 - width
    elif align == "center":
        x = (rect.x0 + rect.x1) / 2 - width / 2
    else:
        x = rect.x0
    fontname = "edit_" + os.path.basename(choice.fontfile).replace(".", "_")
    page.insert_text((x, origin_y), new, fontname=fontname,
                     fontfile=choice.fontfile, fontsize=size, color=rgb)

    # 5. Save to NEW file + changeset.
    doc.save(out, garbage=4, deflate=True, clean=True)
    doc.close()

    warnings = []
    if barcode_present:
        warnings.append(
            "Barcode/MICR-like marks detected on this page. If it encodes the "
            "edited value, the encoded data will DESYNC from the new printed "
            "digits — out of scope, verify manually (§7).")
    if choice.degraded:
        warnings.append(choice.note)

    changeset = {
        "file": path,
        "out": out,
        "page": page_no,
        "rect": m["rect"],
        "old": old,
        "new": new,
        "align": align,
        "font_used": choice.family,
        "font_source": choice.font_source,
        "degraded": choice.degraded,
        "font_note": choice.note,
        "warnings": warnings,
        "fidelity": "visually faithful, not byte-identical kerning (see §3.2)",
    }
    cs_path = out + ".changeset.json"
    # append-friendly: a changeset file is a list of entries
    entries = []
    if os.path.exists(cs_path):
        try:
            entries = json.load(open(cs_path))
        except Exception:
            entries = []
    entries.append(changeset)
    json.dump(entries, open(cs_path, "w"), indent=2)
    changeset["changeset_path"] = cs_path
    return changeset
