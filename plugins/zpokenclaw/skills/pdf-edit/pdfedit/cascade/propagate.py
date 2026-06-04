"""`pdfedit propagate` — cascade a number change through the VERIFIED graph (§7.3).

Refuses unless `reconcile` passes. Changes the targeted line-item amount, then
recomputes subtotal -> tax -> total (and, when the line has qty*price, the unit
price so the row stays internally consistent). Each dependent is rewritten with
the Phase 1 redact-and-reinsert editor, located by its bounding box so identical
values elsewhere are never touched. Finally re-runs `reconcile` on the OUTPUT to
prove the edited document's own math is still consistent.
"""
from __future__ import annotations

import os

import fitz

from .reconcile import reconcile, TOL
from ..edit import edit, _default_out
from ..inspect import find_matches


def format_like(old_raw: str, value: float) -> str:
    """Format `value` mimicking the original token's style (decimals, commas, $)."""
    body = old_raw.replace("$", "").replace(",", "").replace("%", "")
    decimals = len(body.split(".")[1]) if "." in body else 0
    has_comma = "," in old_raw
    has_dollar = "$" in old_raw
    has_pct = "%" in old_raw
    s = f"{value:,.{decimals}f}" if has_comma else f"{value:.{decimals}f}"
    if has_dollar:
        s = "$" + s
    if has_pct:
        s = s + "%"
    return s


def _match_index_for_bbox(path, page_no, old, bbox):
    """1-based occurrence index whose rect overlaps `bbox` (so we edit the right
    cell when a value repeats)."""
    doc = fitz.open(path)
    matches = find_matches(doc[page_no - 1], old)
    doc.close()
    tb = fitz.Rect(bbox)
    for i, m in enumerate(matches):
        r = m["_rect"]
        if not (r.x1 < tb.x0 - 2 or r.x0 > tb.x1 + 2 or r.y1 < tb.y0 - 2 or r.y0 > tb.y1 + 2):
            return i + 1, len(matches)
    return None, len(matches)


def propagate(path, target, new_value, out=None, allow_fallback=False):
    out = out or _default_out(path)
    rec = reconcile(path)
    warnings = []
    if not rec["reconciles"]:
        return {"status": "refused", "reason": "document does not reconcile",
                "reconcile": {k: rec[k] for k in ("reasons", "graph_summary")},
                "advice": "cascade unsafe; use single-number `edit` instead (C5)"}

    g = rec["_graph"]
    try:
        new_amt = float(str(new_value).replace("$", "").replace(",", ""))
    except ValueError:
        return {"status": "refused", "reason": f"bad new value {new_value!r}"}

    # Resolve the target line item.
    t = str(target).strip().lower()
    li = None
    for cand in g["line_items"]:
        lab = (cand["label"] or "").lower()
        if t and (t in lab or t == format_like(cand["amount_loc"]["raw"], cand["amount"]).lower()
                  or _num_eq(t, cand["amount"])):
            li = cand
            break
    if li is None:
        return {"status": "refused",
                "reason": f"target {target!r} did not match a line item",
                "line_items": [c["label"] for c in g["line_items"]]}

    rate = g["tax_rate"] or 0.0
    old_subtotal = g["subtotal"]["value"]
    new_subtotal = round(old_subtotal - li["amount"] + new_amt, 2)
    new_tax = round(new_subtotal * rate / 100.0, 2) if g["tax"] else 0.0
    new_total = round(new_subtotal + new_tax, 2)

    # Build the ordered edit list: {page, old, new, bbox}.
    edits = []
    amt_loc = li["amount_loc"]
    edits.append(_mk(amt_loc, new_amt))
    # keep the row consistent: recompute unit price if qty present and divisible
    if li["qty"]:
        new_price = round(new_amt / li["qty"], 2)
        if abs(new_price * li["qty"] - new_amt) <= TOL:
            # find the price number on the same row
            price_loc = _price_loc_for(rec, li)
            if price_loc is not None:
                edits.append(_mk(price_loc, new_price))
        else:
            warnings.append(f"{li['label']}: new amount {new_amt} not divisible by qty "
                            f"{li['qty']}; left qty*price inconsistent (printed amount updated only)")
    if abs(new_subtotal - old_subtotal) > TOL:
        edits.append(_mk(g["subtotal"], new_subtotal))
    if g["tax"] and abs(new_tax - g["tax"]["value"]) > TOL:
        edits.append(_mk(g["tax"], new_tax))
    if g["total"] and abs(new_total - g["total"]["value"]) > TOL:
        edits.append(_mk(g["total"], new_total))

    if rec.get("barcode_pages"):
        warnings.append(f"Barcode on page(s) {rec['barcode_pages']} may encode the total; "
                        f"its encoded value will DESYNC from the new printed digits (§7).")

    # Apply edits by chaining outputs; locate each by bbox.
    applied = []
    src = path
    tmp_chain = []
    for i, e in enumerate(edits):
        idx, ntot = _match_index_for_bbox(src, e["page"], e["old"], e["bbox"])
        if idx is None:
            return {"status": "error",
                    "reason": f"could not relocate {e['old']!r} on page {e['page']} to edit"}
        step_out = out if i == len(edits) - 1 else f"{out}.step{i}.pdf"
        cs = edit(src, e["page"], e["old"], e["new"], align="right", out=step_out,
                  match=idx if ntot > 1 else None, allow_fallback=allow_fallback)
        applied.append({"location": {"page": e["page"], "bbox": e["bbox"]},
                        "old": e["old"], "new": e["new"], "font_source": cs["font_source"],
                        "degraded": cs["degraded"]})
        if src != path:
            tmp_chain.append(src)
        src = step_out
    for f in tmp_chain:
        try:
            os.remove(f); os.remove(f + ".changeset.json")
        except OSError:
            pass

    # Prove the edited document reconciles.
    post = reconcile(out)
    return {
        "status": "ok",
        "target": li["label"], "new_amount": new_amt,
        "recomputed": {"subtotal": new_subtotal, "tax": new_tax, "tax_rate_pct": rate,
                       "total": new_total},
        "edits": applied,
        "out": out,
        "warnings": warnings,
        "post_edit_reconciles": post["reconciles"],
        "post_edit_reasons": post["reasons"],
    }


def _mk(numdict, value):
    return {"page": numdict["page"], "old": numdict["raw"],
            "new": format_like(numdict["raw"], value), "bbox": numdict["bbox"]}


def _num_eq(s, val):
    try:
        return abs(float(s.replace("$", "").replace(",", "")) - val) <= TOL
    except ValueError:
        return False


def _price_loc_for(rec, li):
    """Find the price number dict on the same row as the line amount."""
    g = rec["_graph"]
    amt = li["amount_loc"]
    from .model import model
    m = model(rec["file"])
    for n in m["numbers"]:
        if (n["page"] == amt["page"] and abs(n["y"] - amt["y"]) <= 1
                and abs(n["value"] - li["price"]) <= TOL and n["x1"] < amt["x0"]):
            return n
    return None
