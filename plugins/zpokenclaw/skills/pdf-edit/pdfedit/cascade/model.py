"""`pdfedit model` — extract every number with position + nearest label (§7.1).

Produces a structured candidate model the reconcile/propagate steps consume:
rows of numbers grouped by baseline, each number tagged with its raw text,
parsed value, page, bbox and nearest left-hand label. Also flags the likely
presence of a barcode (out-of-scope encoded duplicate, §7 edge cases).
"""
from __future__ import annotations

import re

import fitz

# $1,234.56  | 100.00 | 20% | 4 | -50.00
NUM_RE = re.compile(r"[-+]?\$?\d[\d,]*(?:\.\d+)?%?")


def parse_value(raw: str):
    s = raw.replace("$", "").replace(",", "").strip()
    is_pct = s.endswith("%")
    if is_pct:
        s = s[:-1]
    try:
        return float(s), is_pct
    except ValueError:
        return None, is_pct


def _detect_barcode(page: fitz.Page) -> bool:
    """Heuristic: a tight cluster of many narrow vertical filled rects (or an
    image strip) is almost certainly a 1D barcode."""
    try:
        narrow = 0
        for d in page.get_drawings():
            for item in d.get("items", []):
                if item[0] == "re":
                    r = item[1]
                    w, h = abs(r.x1 - r.x0), abs(r.y1 - r.y0)
                    if w < 4 and h > 12:
                        narrow += 1
        return narrow >= 15
    except Exception:
        return False


def extract_numbers(page: fitz.Page, page_no: int):
    spans = []
    for b in page.get_text("dict")["blocks"]:
        for l in b.get("lines", []):
            for s in l.get("spans", []):
                if s["text"].strip():
                    spans.append(s)
    numbers = []
    for s in spans:
        for mobj in NUM_RE.finditer(s["text"]):
            raw = mobj.group()
            val, is_pct = parse_value(raw)
            if val is None:
                continue
            numbers.append({
                "raw": raw, "value": val, "is_percent": is_pct,
                "page": page_no, "bbox": [round(v, 2) for v in s["bbox"]],
                "y": round(s["bbox"][1], 1), "x0": round(s["bbox"][0], 1),
                "x1": round(s["bbox"][2], 1), "font": s["font"],
                "span_text": s["text"],
            })
    # nearest left label per number (same baseline band)
    for n in numbers:
        label = None
        best_dx = 1e9
        for s in spans:
            if NUM_RE.fullmatch(s["text"].strip()):
                continue
            if abs(s["bbox"][1] - n["y"]) <= 3 and s["bbox"][2] <= n["x0"] + 1:
                dx = n["x0"] - s["bbox"][2]
                if 0 <= dx < best_dx:
                    best_dx, label = dx, s["text"].strip()
        n["label"] = label
    return numbers


def model(path: str) -> dict:
    doc = fitz.open(path)
    out = {"file": path, "pages": doc.page_count, "numbers": [], "barcode_pages": []}
    for i in range(doc.page_count):
        page = doc[i]
        out["numbers"].extend(extract_numbers(page, i + 1))
        if _detect_barcode(page):
            out["barcode_pages"].append(i + 1)
    doc.close()
    # group into rows by (page, y)
    rows = {}
    for n in out["numbers"]:
        rows.setdefault((n["page"], n["y"]), []).append(n)
    out["rows"] = [
        {"page": k[0], "y": k[1], "values": [r["value"] for r in sorted(v, key=lambda z: z["x0"])],
         "raws": [r["raw"] for r in sorted(v, key=lambda z: z["x0"])]}
        for k, v in sorted(rows.items())
    ]
    if out["barcode_pages"]:
        out["warning_barcode"] = (
            f"Barcode-like marks detected on page(s) {out['barcode_pages']}. If a "
            f"barcode/MICR encodes an amount, editing the printed digits will DESYNC "
            f"it from the encoded value — out of scope (§7 edge cases).")
    return out
