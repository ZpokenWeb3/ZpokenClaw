"""`pdfedit inspect` — read-only pre-flight (§6.1).

Locates a text span, captures everything `edit` needs (font, size, color,
style, baseline origin, bbox), and reports whether the font is embedded /
subset / full plus its glyph coverage. Emits JSON the agent and `edit` consume.

Refuses (0 matches) or requires disambiguation (>1 match) — never guesses.
"""
from __future__ import annotations

import fitz
from fontTools.ttLib import TTFont

from . import fonts


def color_int_to_rgb(c):
    """PyMuPDF span color is an int (0xRRGGBB) or 0 for black."""
    if not isinstance(c, int):
        return (0.0, 0.0, 0.0)
    return ((c >> 16 & 255) / 255.0, (c >> 8 & 255) / 255.0, (c & 255) / 255.0)


def _rects_overlap(a, b, tol=2.0):
    return not (a.x1 < b.x0 - tol or a.x0 > b.x1 + tol or
                a.y1 < b.y0 - tol or a.y0 > b.y1 + tol)


def find_matches(page: fitz.Page, text: str):
    """Return a list of matches: {rect, span:{text,font,size,color,flags,origin,bbox}}.
    Each search_for rect is associated with the text span it overlaps so we can
    recover font/style metadata for re-insertion."""
    rects = page.search_for(text)
    spans = []
    for b in page.get_text("dict")["blocks"]:
        for l in b.get("lines", []):
            for s in l.get("spans", []):
                spans.append(s)
    matches = []
    for r in rects:
        best, best_area = None, -1.0
        for s in spans:
            sb = fitz.Rect(s["bbox"])
            if _rects_overlap(r, sb) and text in s["text"]:
                area = (min(r.x1, sb.x1) - max(r.x0, sb.x0))
                if area > best_area:
                    best, best_area = s, area
        # fall back to any overlapping span even if text spans a boundary
        if best is None:
            for s in spans:
                if _rects_overlap(r, fitz.Rect(s["bbox"])):
                    best = s
                    break
        matches.append({"rect": [round(v, 2) for v in r],
                        "_rect": r,
                        "span": best})
    return matches


def font_report(doc: fitz.Document, page: fitz.Page, span_font: str) -> dict:
    """Embedded? subset? full? plus covered ASCII-ish glyph count."""
    target = fonts.strip_subset_prefix(span_font)
    info = {"basefont": None, "embedded": False, "subset": False,
            "family": fonts.family_of(span_font), "glyph_count": None}
    for f in page.get_fonts(full=True):
        xref, ext, ftype, basefont = f[0], f[1], f[2], f[3]
        if fonts.strip_subset_prefix(basefont) != target:
            continue
        info["basefont"] = basefont
        info["subset"] = "+" in basefont and len(basefont.split("+", 1)[0]) == 6
        try:
            _, fext, _, content = doc.extract_font(xref)
        except Exception:
            content, fext = b"", "n/a"
        info["embedded"] = bool(content) and fext not in ("n/a", "", None)
        info["type"] = ftype
        if info["embedded"]:
            import os, tempfile
            fd, p = tempfile.mkstemp(suffix="." + fext)
            os.write(fd, content); os.close(fd)
            try:
                info["glyph_count"] = len(fonts.font_codepoints(TTFont(p, lazy=True)))
            except Exception:
                pass
            finally:
                os.unlink(p)
        break
    return info


def inspect(path: str, page_no: int, text: str) -> dict:
    """page_no is 1-based."""
    doc = fitz.open(path)
    if page_no < 1 or page_no > doc.page_count:
        raise ValueError(f"page {page_no} out of range (1..{doc.page_count})")
    page = doc[page_no - 1]
    matches = find_matches(page, text)
    out = {
        "file": path,
        "page": page_no,
        "search": text,
        "match_count": len(matches),
        "matches": [],
        "status": "ok",
    }
    for m in matches:
        s = m["span"]
        entry = {"rect": m["rect"]}
        if s:
            entry["span"] = {
                "text": s["text"],
                "font": s["font"],
                "size": round(s["size"], 2),
                "color": s.get("color", 0),
                "rgb": [round(v, 3) for v in color_int_to_rgb(s.get("color", 0))],
                "flags": s.get("flags", 0),
                "origin": [round(v, 2) for v in s.get("origin", (0, 0))],
                "bbox": [round(v, 2) for v in s["bbox"]],
                "font_info": font_report(doc, page, s["font"]),
            }
        out["matches"].append(entry)
    if len(matches) == 0:
        out["status"] = "error"
        out["error"] = f"0 matches for {text!r} on page {page_no}. Nothing to edit."
    elif len(matches) > 1:
        out["status"] = "ambiguous"
        out["error"] = (f"{len(matches)} matches for {text!r} on page {page_no}. "
                        f"Disambiguate by occurrence index (--match N) before editing.")
    doc.close()
    return out
