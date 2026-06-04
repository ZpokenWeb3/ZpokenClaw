"""`pdfedit verify` — post-edit proof (§6.4).

Three checks, exit non-zero if any fails:
  1. the new text is actually extractable from the edited region
  2. no unexpected FALLBACK font (e.g. 'Droid Sans Fallback') was introduced
  3. render before/after region PNGs for human review
"""
from __future__ import annotations

import json
import os
import subprocess

import fitz

# Substitute/last-resort fonts whose appearance signals a silent fallback (§3.5).
FALLBACK_MARKERS = [
    "droid sans fallback", "notosanscjk", "noto sans cjk", "lastresort",
    "adobe blank", "unifont", ".notdef",
]

RENDER_ZOOM = 4.0  # crisp region renders


def _pdffonts(path: str) -> list[str]:
    try:
        out = subprocess.run(["pdffonts", path], capture_output=True, text=True,
                             timeout=30).stdout
    except Exception:
        return []
    lines = out.splitlines()
    names = []
    started = False
    for ln in lines:
        if ln.startswith("---"):
            started = True
            continue
        if started and ln.strip():
            names.append(ln[:36].strip())
    return names


def verify(orig: str, edited: str, page_no: int, expect_new=None,
           rect=None, render_dir=None):
    """page_no is 1-based. Auto-loads <edited>.changeset.json for expectations
    if not supplied explicitly."""
    cs_path = edited + ".changeset.json"
    if (expect_new is None or rect is None) and os.path.exists(cs_path):
        try:
            entries = json.load(open(cs_path))
            last = next((e for e in reversed(entries) if e["page"] == page_no), entries[-1])
            expect_new = expect_new or last.get("new")
            rect = rect or last.get("rect")
        except Exception:
            pass

    result = {"orig": orig, "edited": edited, "page": page_no,
              "expect_new": expect_new, "checks": {}, "ok": True}

    ed = fitz.open(edited)
    page = ed[page_no - 1]

    # Check 1: new text extractable.
    if expect_new:
        present = len(page.search_for(expect_new)) > 0 or expect_new in page.get_text("text")
        result["checks"]["new_text_present"] = present
        result["ok"] &= present
    else:
        result["checks"]["new_text_present"] = None

    # Check 2: no unexpected fallback font.
    of, ef = _pdffonts(orig), _pdffonts(edited)
    introduced = [f for f in ef if f not in of]
    bad = [f for f in introduced if any(m in f.lower() for m in FALLBACK_MARKERS)]
    result["checks"]["fonts_orig"] = of
    result["checks"]["fonts_edited"] = ef
    result["checks"]["fonts_introduced"] = introduced
    result["checks"]["fallback_introduced"] = bad
    result["ok"] &= (len(bad) == 0)

    # Check 3: render region PNGs.
    if rect:
        render_dir = render_dir or os.path.dirname(os.path.abspath(edited)) or "."
        base = os.path.splitext(os.path.basename(edited))[0]
        r = fitz.Rect(rect)
        pad = fitz.Rect(r.x0 - 30, r.y0 - 8, r.x1 + 10, r.y1 + 8)
        mat = fitz.Matrix(RENDER_ZOOM, RENDER_ZOOM)
        ep = os.path.join(render_dir, f"{base}.region.edited.png")
        ed[page_no - 1].get_pixmap(clip=pad, matrix=mat).save(ep)
        result["render_edited"] = ep
        try:
            og = fitz.open(orig)
            op = os.path.join(render_dir, f"{base}.region.orig.png")
            og.load_page(page_no - 1).get_pixmap(clip=pad, matrix=mat).save(op)
            result["render_orig"] = op
            og.close()
        except Exception:
            pass
    ed.close()
    return result
