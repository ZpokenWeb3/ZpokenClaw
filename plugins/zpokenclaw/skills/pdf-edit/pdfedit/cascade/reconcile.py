"""`pdfedit reconcile` — THE TRUST GATE (§7.2, non-negotiable).

Hypothesise the invoice formula graph and verify it reproduces EVERY
participating number exactly (within a cent). The critical anti-cheat rule:
the tax rate must come from an EXPLICIT source (a '%' token / a '(NN%)' label)
or match a known standard rate — never a rate reverse-engineered from the tax
figure itself (which would always "fit" and let a mixed-rate doc pass).

If the document does not reconcile -> REFUSE to cascade (callers fall back to
single-number `edit`). A document whose own math we cannot explain is not safe
to cascade.
"""
from __future__ import annotations

import re

from .model import model

TOL = 0.011  # one cent (plus a hair for float noise)
STANDARD_RATES = [0, 5, 6, 7, 7.5, 8, 8.25, 9, 10, 12, 12.5, 15, 17.5, 18,
                  19, 20, 21, 22, 23, 24, 25, 27]
PCT_IN_LABEL = re.compile(r"\(?(\d+(?:\.\d+)?)\s*%")


def _find(numbers, *keywords):
    """First number whose label contains any keyword (case-insensitive)."""
    for n in numbers:
        lab = (n.get("label") or "").lower()
        if any(k in lab for k in keywords):
            return n
    return None


def reconcile(path: str) -> dict:
    m = model(path)
    nums = [n for n in m["numbers"] if not n["is_percent"]]
    pct_tokens = [n for n in m["numbers"] if n["is_percent"]]
    reasons = []

    subtotal = _find(nums, "subtotal", "sub total", "sub-total")
    tax = _find(nums, "tax", "vat", "gst")

    # 'total' must NOT be the subtotal ("Subtotal" contains "total"). Prefer a
    # grand-total / amount-due line; otherwise the last 'total' that isn't sub.
    total = None
    for n in nums:
        lab = (n.get("label") or "").lower()
        if "subtotal" in lab or "sub total" in lab or "sub-total" in lab:
            continue
        if any(k in lab for k in ("grand total", "total", "amount due", "balance due")):
            total = n  # keep last match (grand total is usually at the bottom)

    # Money column = x1 of subtotal (right-aligned amounts share x1).
    money_x1 = subtotal["x1"] if subtotal else (total["x1"] if total else None)

    # Line items: prefer rows where qty*price == amount.
    line_items = []
    used_ids = set()
    by_row = {}
    for n in nums:
        by_row.setdefault((n["page"], n["y"]), []).append(n)
    for key, row in by_row.items():
        row = sorted(row, key=lambda z: z["x0"])
        if len(row) >= 3 and abs(row[0]["value"] * row[1]["value"] - row[-1]["value"]) <= TOL:
            line_items.append({"label": row[-1].get("label"),
                               "qty": row[0]["value"], "price": row[1]["value"],
                               "amount": row[-1]["value"], "amount_loc": row[-1]})
            for r in row:
                used_ids.add(id(r))

    # Fallback: no qty*price rows -> amounts are right-column money numbers that
    # sit ABOVE the subtotal and aren't subtotal/tax/total.
    if not line_items and subtotal:
        for n in nums:
            if n is subtotal or n is total or n is tax:
                continue
            same_col = money_x1 is not None and abs(n["x1"] - money_x1) <= 2
            above = (n["page"], n["y"]) < (subtotal["page"], subtotal["y"])
            if same_col and above:
                line_items.append({"label": n.get("label"), "qty": None,
                                   "price": None, "amount": n["value"], "amount_loc": n})
                used_ids.add(id(n))

    graph = {"line_items": line_items,
             "subtotal": subtotal, "tax": tax, "total": total,
             "money_x1": money_x1, "tolerance": TOL}

    if subtotal is None:
        reasons.append("no 'subtotal' line found")
    if total is None:
        reasons.append("no 'total' line found")
    if not line_items:
        reasons.append("no line-item amounts identified")

    # Check A: sum(line amounts) == subtotal
    if subtotal and line_items:
        s = sum(li["amount"] for li in line_items)
        if abs(s - subtotal["value"]) > TOL:
            reasons.append(f"line amounts sum to {s:.2f} but subtotal is "
                           f"{subtotal['value']:.2f}")

    # Check B: tax explained by an EXPLICIT or standard rate.
    rate = None
    if tax and subtotal and subtotal["value"]:
        # explicit % in the tax label or a nearby % token
        lab = (tax.get("label") or "") + " " + (tax.get("span_text") or "")
        mlab = PCT_IN_LABEL.search(lab)
        cand = []
        if mlab:
            cand.append(float(mlab.group(1)))
        for p in pct_tokens:
            cand.append(p["value"])
        cand.extend(STANDARD_RATES)
        for r in cand:
            if abs(subtotal["value"] * r / 100.0 - tax["value"]) <= TOL:
                rate = r
                break
        if rate is None:
            reasons.append(f"tax {tax['value']:.2f} on subtotal "
                           f"{subtotal['value']:.2f} ({tax['value']/subtotal['value']*100:.3f}%) "
                           f"matches no explicit or standard rate — possible mixed rates")
    elif tax is None:
        rate = 0.0  # no tax line -> total should equal subtotal
    graph["tax_rate"] = rate

    # Check C: subtotal + tax == total
    if subtotal and total:
        taxval = tax["value"] if tax else 0.0
        if abs(subtotal["value"] + taxval - total["value"]) > TOL:
            reasons.append(f"subtotal+tax ({subtotal['value']+taxval:.2f}) != total "
                           f"({total['value']:.2f})")

    # Check D: every qty*price line re-multiplies.
    for li in line_items:
        if li["qty"] is not None and abs(li["qty"] * li["price"] - li["amount"]) > TOL:
            reasons.append(f"{li['label']}: {li['qty']}*{li['price']} != {li['amount']}")

    reconciles = len(reasons) == 0 and rate is not None
    return {
        "file": path,
        "reconciles": reconciles,
        "reasons": reasons,
        "graph_summary": {
            "line_items": [{"label": li["label"], "qty": li["qty"],
                            "price": li["price"], "amount": li["amount"]} for li in line_items],
            "subtotal": subtotal["value"] if subtotal else None,
            "tax": tax["value"] if tax else None,
            "tax_rate_pct": rate,
            "total": total["value"] if total else None,
        },
        "barcode_pages": m.get("barcode_pages", []),
        "_graph": graph,  # internal: number dicts with bbox for propagate
        "advice": ("safe to cascade" if reconciles else
                   "REFUSE cascade; fall back to single-number `edit`"),
    }
