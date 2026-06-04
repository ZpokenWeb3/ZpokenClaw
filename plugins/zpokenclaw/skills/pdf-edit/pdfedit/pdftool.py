"""General PDF editor — `pdf <verb> ...`.

Designed to be driven by an agent from a chat message: do exactly what's asked,
pick sensible defaults, never refuse or ask follow-up questions. Every verb
writes a NEW file (the source is never modified) and prints a one-line summary
plus the output path so the agent can send the file back.

Verbs:
  info     <in>                                  pages, size, metadata, encryption
  text     <in> [--pages 1-3]                    extract text
  replace  <in> "<old>" "<new>" [--pages] [--align] [-o out]   change text/numbers (ALL matches)
  addtext  <in> <page> <x> <y> "<text>" [--size --color --rotate -o out]
  watermark<in> "<text>" [--opacity --size --color -o out]
  redact   <in> "<text>" [--pages -o out]        black out every occurrence
  merge    <out> <in1> <in2> ...                 concatenate
  split    <in> [--every N | --ranges 1-3,4-6] [--outdir D]
  pages    <in> --keep 1,3-5  | --delete 2,4  | --order 3,1,2  [-o out]
  rotate   <in> <degrees> [--pages -o out]
  image    <in> <page> <imgfile> <x> <y> <w> <h> [-o out]   stamp an image
  compress <in> [-o out]
  encrypt  <in> <password> [-o out]
  decrypt  <in> <password> [-o out]
  render   <in> [--pages --dpi --outdir D]       pages -> PNG

All page numbers are 1-based. `--pages` accepts e.g. "1,3-5" (default: all).
"""
from __future__ import annotations

import argparse
import os
import re
import sys

import fitz


# ----------------------------------------------------------------------------- helpers
def out_path(src, suffix, ext=".pdf"):
    stem, _ = os.path.splitext(src)
    return f"{stem}.{suffix}{ext}"


def _save(d, out, **kw):
    """Save, tolerating out == the open input file (PyMuPDF forbids a direct
    overwrite): write to a temp then atomically replace. Lets callers/agents
    pass --out equal to the input without erroring."""
    try:
        same = bool(d.name) and os.path.realpath(out) == os.path.realpath(d.name)
    except Exception:
        same = False
    if same:
        tmp = out + ".tmp_save.pdf"
        d.save(tmp, **kw)
        d.close()
        os.replace(tmp, out)
    else:
        d.save(out, **kw)


def parse_pages(spec, npages):
    """'1,3-5' -> [0,2,3,4] (0-based). None/empty -> all pages."""
    if not spec:
        return list(range(npages))
    out = []
    for part in str(spec).replace(" ", "").split(","):
        if not part:
            continue
        if "-" in part:
            a, b = part.split("-", 1)
            a = int(a) if a else 1
            b = int(b) if b else npages
            out.extend(range(a - 1, b))
        else:
            out.append(int(part) - 1)
    return [p for p in out if 0 <= p < npages]


def parse_color(s):
    if not s:
        return (0, 0, 0)
    s = s.strip().lower()
    named = {"black": (0, 0, 0), "white": (1, 1, 1), "red": (1, 0, 0),
             "green": (0, 0.5, 0), "blue": (0, 0, 1), "gray": (0.5, 0.5, 0.5),
             "yellow": (1, 1, 0), "orange": (1, 0.55, 0)}
    if s in named:
        return named[s]
    if s.startswith("#") and len(s) == 7:
        return tuple(int(s[i:i + 2], 16) / 255 for i in (1, 3, 5))
    return (0, 0, 0)


def done(msg, path=None):
    print(msg + (f"\n→ {path}" if path else ""))
    return 0


# ----------------------------------------------------------------------------- verbs
def v_info(a):
    d = fitz.open(a.input)
    m = d.metadata or {}
    print(f"{os.path.basename(a.input)}: {d.page_count} pages, "
          f"{'encrypted' if d.is_encrypted else 'not encrypted'}")
    if d.page_count:
        r = d[0].rect
        print(f"page size: {r.width:.0f} x {r.height:.0f} pt")
    for k in ("title", "author", "subject", "creator", "producer"):
        if m.get(k):
            print(f"{k}: {m[k]}")
    return 0


def v_text(a):
    d = fitz.open(a.input)
    for p in parse_pages(a.pages, d.page_count):
        print(d[p].get_text("text"), end="")
    return 0


_NUMERIC = set("0123456789.,£$€-+ ")


def _is_numeric_target(s):
    s = s.strip()
    return bool(s) and all(c in _NUMERIC for c in s) and any(c.isdigit() for c in s)


def builtin_for(span):
    """Map a span's font to a round-trip-safe base-14 builtin (always embeds with
    a proper cmap, so the reinserted text stays extractable/verifiable). Serif
    stays serif, mono stays mono, bold/italic preserved."""
    bf = span.get("font", "").split("+")[-1].lower()
    flags = span.get("flags", 0)
    bold = bool(flags & 16) or "bold" in bf or "black" in bf or "semibold" in bf
    italic = bool(flags & 2) or "italic" in bf or "oblique" in bf
    if "courier" in bf or "mono" in bf or (flags & 8):
        fam = ("cour", "cobo", "coit", "cobi")
    elif "times" in bf or "serif" in bf or "georgia" in bf or "roman" in bf or (flags & 4):
        fam = ("tiro", "tibo", "tiit", "tibi")
    else:
        fam = ("helv", "hebo", "heit", "hebi")
    return fam[(2 if italic else 0) + (1 if bold else 0)]


def _dedupe_rects(rects, tol=2.0):
    """Collapse near-duplicate/overlapping search hits (these bank PDFs often
    return several rects for one visible number)."""
    kept = []
    for r in sorted(rects, key=lambda r: (round(r.y0, 1), round(r.x0, 1))):
        if not any(_rects_overlap(r, k, tol) and
                   abs(r.x0 - k.x0) < tol and abs(r.y0 - k.y0) < tol for k in kept):
            kept.append(r)
    return kept


def _apply_replace(d, old, new, pages=None, exact=None, substring=False, align="keep"):
    """Replace `old`->`new` on an OPEN document, returning how many landed.
    Find-all-once (no re-search, so a value never re-matches its own output),
    exact whole-token matching for numbers, round-trip-safe builtin reinsert.
    Shared by `replace` and `cascade`."""
    from .inspect import find_matches, color_int_to_rgb, _rects_overlap
    if exact is None:
        exact = (not substring) and _is_numeric_target(old)
    if align == "keep":
        align = "right" if _is_numeric_target(old) else "left"
    changed = 0
    for p in parse_pages(pages, d.page_count):
        page = d[p]
        edits = []
        for m in find_matches(page, old):
            span = m["span"]
            if not span:
                continue
            stext = span.get("text", "")
            if exact:
                i = stext.find(old)
                before = stext[i - 1] if i > 0 else ""
                after = stext[i + len(old):][:1]
                if (before and before in "0123456789.,£$€") or \
                   (after and after in "0123456789.,"):
                    continue  # old is a substring of a larger number -> skip
            edits.append((m["_rect"], span))
        seen, uniq = [], []
        for rect, span in edits:
            if not any(_rects_overlap(rect, k, 2.0) and abs(rect.x0 - k.x0) < 2.0
                       and abs(rect.y0 - k.y0) < 2.0 for k in seen):
                seen.append(rect)
                uniq.append((rect, span))
        if not uniq:
            continue
        for rect, _ in uniq:
            # fill=False: don't paint a white box (that would punch a hole through
            # any shaded/stippled cell background). apply_redactions with
            # images/graphics = *_NONE strips ONLY the old text glyphs and leaves
            # the underlying background image + vector line-art intact, so the new
            # number lands on the original background.
            page.add_redact_annot(rect, fill=False)
        page.apply_redactions(images=fitz.PDF_REDACT_IMAGE_NONE,
                              graphics=fitz.PDF_REDACT_LINE_ART_NONE)
        for rect, span in uniq:
            size = span["size"]
            rgb = color_int_to_rgb(span.get("color", 0))
            fontname = builtin_for(span)
            w = fitz.Font(fontname).text_length(new, fontsize=size)
            x = (rect.x1 - w if align == "right" else
                 (rect.x0 + rect.x1) / 2 - w / 2 if align == "center" else rect.x0)
            page.insert_text((x, span["origin"][1]), new, fontname=fontname,
                             fontsize=size, color=rgb)
            changed += 1
    return changed, align


def v_replace(a):
    out = a.out or out_path(a.input, "edited")
    d = fitz.open(a.input)
    exact = a.exact or None if not a.substring else False
    changed, align = _apply_replace(d, a.old, a.new, a.pages, exact, a.substring, a.align)
    _save(d, out, garbage=4, deflate=True, clean=True)
    mode = "exact" if (exact or (not a.substring and _is_numeric_target(a.old))) else "substring"
    res = done(f"replaced {changed} occurrence(s) of {a.old!r} with {a.new!r} "
               f"[{mode}, {align}-aligned]", out)
    # Steer the agent off repeated single replaces when it's really editing a
    # statement: changing one balance by hand desyncs every dependent total.
    if _is_numeric_target(a.old) and _reconcile_line(fitz.open(a.input)):
        print("note: this PDF looks like a statement/ledger with running balances. "
              "If you're adding/subtracting money and need EVERY dependent balance "
              "to move together, don't repeat `replace` — use ONE command:\n"
              f"  pdf cascade {a.input} --delta <amount> --auto", file=sys.stderr)
    return res


def _parse_money(s):
    """'£7,110.00' -> (7110.0, '£', 2)  ; keeps prefix + decimal places."""
    s = s.strip()
    prefix = ""
    if s[:1] in "£$€":
        prefix, s = s[0], s[1:]
    val = float(s.replace(",", ""))
    dp = len(s.split(".")[1]) if "." in s else 2
    return val, prefix, dp


def _fmt_money(val, prefix, dp):
    return f"{prefix}{val:,.{dp}f}"


_MONEY_RE = re.compile(r'^-?[£$€]?[\d,]+\.\d{2}$')
# labels whose figure must NOT move when you add/subtract money (they predate or
# are unaffected by the new entry); `in`/`out` is resolved by the sign of delta.
_KEEP_OPENING = ("opening", "brought forward", "b/fwd", "bfwd", "balance b/f")


def _detect_balance_figures(d, delta):
    """Auto-find the figures a cascade must shift on a statement/ledger.
    Returns (shift, keep) where each is a list of (value_str, label) — `shift`
    is every figure in the rightmost (running-balance) money column plus the
    summary 'paid in'/'closing' (for +delta) figures, EXCLUDING the opening
    balance and the unaffected summary side (paid out for +delta). Label-aware so
    it never moves an opening balance or the wrong summary total."""
    money = []  # (page, x0, y0, x1, text)
    for pno in range(d.page_count):
        for w in d[pno].get_text("words"):
            if _MONEY_RE.match(w[4]):
                money.append((pno, w[0], w[1], w[2], w[4]))
    if not money:
        return [], []
    # rightmost column = cluster of money tokens sharing the largest right edge
    right = max(m[3] for m in money)
    col = [m for m in money if right - m[3] <= 6.0]
    col.sort(key=lambda m: (m[0], m[2]))  # document order (page, then y)

    def label_left_of(pno, y0, x0):
        """nearest words on the same line to the left of the figure -> lowercased."""
        parts = []
        for w in d[pno].get_text("words"):
            if abs(w[1] - y0) <= 3.0 and w[2] <= x0 + 1 and not _MONEY_RE.match(w[4]):
                parts.append((w[0], w[4]))
        return " ".join(t for _, t in sorted(parts)).lower()

    def num(s):
        return float(s.replace(",", "").lstrip("£$€"))

    # The opening balance is the FIRST brought-forward/opening figure; keep every
    # occurrence of THAT amount (it shows up twice: summary + first ledger row).
    # Later "carried/brought forward" lines are real running balances and DO move.
    opening_val = None
    for pno, x0, y0, x1, txt in col:
        if any(k in label_left_of(pno, y0, x0) for k in _KEEP_OPENING):
            opening_val = num(txt); break

    adding = delta >= 0
    shift, keep = [], []
    for pno, x0, y0, x1, txt in col:
        lab = label_left_of(pno, y0, x0)
        if opening_val is not None and abs(num(txt) - opening_val) < 0.005:
            keep.append((txt, lab or "opening balance")); continue
        # summary debit/credit totals: only the side matching the delta sign moves
        if ("paid out" in lab or "payments out" in lab) and adding:
            keep.append((txt, lab)); continue
        if ("paid in" in lab or "payments in" in lab) and not adding:
            keep.append((txt, lab)); continue
        shift.append((txt, lab))
    # de-dupe shift list by value (apply hits every occurrence anyway)
    uniq, sv = [], set()
    for v, lab in shift:
        if v not in sv:
            sv.add(v); uniq.append((v, lab))
    return uniq, keep


def _reconcile_line(d):
    """Best-effort summary check: find Opening, Paid-In, Paid-Out, Closing by label
    and return a human verdict string, or '' if the four can't be located."""
    fields = {}
    for pno in range(d.page_count):
        words = d[pno].get_text("words")
        for w in words:
            if not _MONEY_RE.match(w[4]):
                continue
            lab = " ".join(t for _, t in sorted(
                            (ww[0], ww[4]) for ww in words
                            if abs(ww[1] - w[1]) <= 3.0 and ww[2] <= w[0] + 1
                            and not _MONEY_RE.match(ww[4]))).lower()
            v = float(w[4].replace(",", "").lstrip("£$€"))
            if "opening" in lab and "opening" not in fields: fields["opening"] = v
            elif ("paid in" in lab or "payments in" in lab) and "in" not in fields: fields["in"] = v
            elif ("paid out" in lab or "payments out" in lab) and "out" not in fields: fields["out"] = v
            elif "closing" in lab and "closing" not in fields: fields["closing"] = v
    if {"opening", "in", "out", "closing"} <= set(fields):
        got = fields["opening"] + fields["in"] - fields["out"]
        ok = abs(got - fields["closing"]) < 0.005
        mark = "OK" if ok else "MISMATCH"
        return (f"reconcile [{mark}]: opening {fields['opening']:,.2f} + in "
                f"{fields['in']:,.2f} - out {fields['out']:,.2f} = {got:,.2f} "
                f"vs closing {fields['closing']:,.2f}")
    return ""


def v_cascade(a):
    """Shift a set of running-balance / summary figures by a fixed delta, applied
    as batched exact replacements across every page. Each value's new amount =
    old + delta, formatted identically (thousands separators, decimals, £ prefix).
    Use for 'add X and cascade through all balances' on statements/ledgers.
    With --auto, the figures are detected for you (rightmost balance column +
    matching summary totals, excluding the opening balance); --detect previews
    that detection without writing."""
    out = a.out or out_path(a.input, "cascaded")
    delta = float(str(a.delta).replace(",", "").lstrip("£$€"))
    d = fitz.open(a.input)
    if a.auto or a.detect:
        shift, keep = _detect_balance_figures(d, delta)
        if not shift:
            print("error: --auto found no running-balance column; pass --values "
                  "manually (see `pdf text`).", file=sys.stderr)
            return 1
        kept = ", ".join(f"{v} ({lab})" for v, lab in keep) or "(none)"
        print(f"detected balance column — will SHIFT {len(shift)} figure(s) by "
              f"{'+' if delta >= 0 else ''}{delta:,.2f}:")
        for v, lab in shift:
            print(f"    {v:>14}   [{lab or 'running balance'}]")
        print(f"  keeping FIXED: {kept}")
        if a.detect:
            vlist = ";".join(v for v, _ in shift)
            print(f"\nto apply:  pdf cascade {a.input} --delta {a.delta} "
                  f"--values \"{vlist}\"")
            return done("", a.input)  # no write on --detect
        values = [v for v, _ in shift]
    else:
        if not a.values:
            print("error: pass --values \"v1;v2;...\" or use --auto to detect them.",
                  file=sys.stderr)
            return 1
        # split on ';' (values themselves contain ',' thousands separators)
        values = [v.strip() for v in a.values.split(";") if v.strip()]
    report, total = [], 0
    for old in values:
        try:
            val, prefix, dp = _parse_money(old)
        except Exception:
            report.append(f"  ! skipped {old!r} (not a number)")
            continue
        new = _fmt_money(val + delta, prefix, dp)
        n, _ = _apply_replace(d, old, new, a.pages, exact=True, align="keep")
        total += n
        report.append(f"  {old:>14} -> {new:<14} ({n} hit{'s' if n != 1 else ''})")
    _save(d, out, garbage=4, deflate=True, clean=True)
    sign = "+" if delta >= 0 else ""
    print(f"cascaded {sign}{delta:,.2f} across {len(values)} value(s), "
          f"{total} replacement(s):")
    print("\n".join(report))
    rec = _reconcile_line(fitz.open(out))
    if rec:
        print(rec)
    return done("", out)


def v_addtext(a):
    out = a.out or out_path(a.input, "annotated")
    d = fitz.open(a.input)
    page = d[a.page - 1]
    page.insert_text((a.x, a.y), a.text, fontsize=a.size, color=parse_color(a.color),
                     rotate=a.rotate)
    _save(d, out, garbage=4, deflate=True, clean=True)
    return done(f"added text on page {a.page}", out)


def v_watermark(a):
    out = a.out or out_path(a.input, "watermarked")
    d = fitz.open(a.input)
    col = parse_color(a.color or "gray")
    font = fitz.Font("helv")
    for page in d:
        r = page.rect
        tw = fitz.TextWriter(r)
        tw.append((r.width * 0.15, r.height * 0.6), a.text, font=font, fontsize=a.size)
        pivot = fitz.Point(r.width / 2, r.height / 2)
        morph = (pivot, fitz.Matrix(45))  # rotate 45° about the page centre
        tw.write_text(page, color=col, opacity=a.opacity, morph=morph)
    _save(d, out, garbage=4, deflate=True, clean=True)
    return done(f"stamped watermark {a.text!r} on {d.page_count} page(s)", out)


def v_redact(a):
    from .inspect import find_matches
    out = a.out or out_path(a.input, "redacted")
    d = fitz.open(a.input)
    n = 0
    for p in parse_pages(a.pages, d.page_count):
        page = d[p]
        for m in find_matches(page, a.text):
            page.add_redact_annot(m["_rect"], fill=(0, 0, 0))
            n += 1
        page.apply_redactions()
    _save(d, out, garbage=4, deflate=True, clean=True)
    return done(f"redacted {n} occurrence(s) of {a.text!r}", out)


def v_merge(a):
    res = fitz.open()
    for f in a.inputs:
        res.insert_pdf(fitz.open(f))
    res.save(a.output, garbage=4, deflate=True)
    return done(f"merged {len(a.inputs)} files -> {res.page_count} pages", a.output)


def v_split(a):
    d = fitz.open(a.input)
    outdir = a.outdir or os.path.dirname(os.path.abspath(a.input)) or "."
    os.makedirs(outdir, exist_ok=True)
    stem = os.path.splitext(os.path.basename(a.input))[0]
    written = []
    if a.ranges:
        groups = [parse_pages(r, d.page_count) for r in a.ranges.split(",")] \
            if False else None
        # treat --ranges "1-3,5-6" as groups separated by spaces is ambiguous;
        # accept semicolon-separated groups: "1-3;5-6"
        spec = a.ranges.replace(" ", "")
        groups = [parse_pages(g, d.page_count) for g in spec.split(";")]
        for i, g in enumerate(groups, 1):
            nd = fitz.open(); nd.insert_pdf(d, from_page=g[0], to_page=g[-1])
            op = os.path.join(outdir, f"{stem}.part{i}.pdf"); nd.save(op); written.append(op)
    else:
        every = a.every or 1
        for i in range(0, d.page_count, every):
            nd = fitz.open(); nd.insert_pdf(d, from_page=i, to_page=min(i + every - 1, d.page_count - 1))
            op = os.path.join(outdir, f"{stem}.p{i+1}.pdf"); nd.save(op); written.append(op)
    return done(f"split into {len(written)} file(s) in {outdir}",
                "\n  ".join(written))


def v_pages(a):
    out = a.out or out_path(a.input, "pages")
    d = fitz.open(a.input)
    if a.order:
        sel = [int(x) - 1 for x in a.order.replace(" ", "").split(",")]
        d.select(sel)
    elif a.keep:
        d.select(parse_pages(a.keep, d.page_count))
    elif a.delete:
        for p in sorted(set(parse_pages(a.delete, d.page_count)), reverse=True):
            d.delete_page(p)
    _save(d, out, garbage=4, deflate=True)
    return done(f"now {d.page_count} page(s)", out)


def v_rotate(a):
    out = a.out or out_path(a.input, "rotated")
    d = fitz.open(a.input)
    for p in parse_pages(a.pages, d.page_count):
        d[p].set_rotation((d[p].rotation + a.degrees) % 360)
    _save(d, out, garbage=4, deflate=True)
    return done(f"rotated by {a.degrees}°", out)


def v_image(a):
    out = a.out or out_path(a.input, "stamped")
    d = fitz.open(a.input)
    rect = fitz.Rect(a.x, a.y, a.x + a.w, a.y + a.h)
    d[a.page - 1].insert_image(rect, filename=a.imgfile)
    _save(d, out, garbage=4, deflate=True)
    return done(f"placed image on page {a.page}", out)


def v_compress(a):
    out = a.out or out_path(a.input, "compressed")
    d = fitz.open(a.input)
    _save(d, out, garbage=4, deflate=True, clean=True, deflate_images=True,
           deflate_fonts=True)
    b0, b1 = os.path.getsize(a.input), os.path.getsize(out)
    return done(f"compressed {b0//1024} KB -> {b1//1024} KB "
                f"({100*(b0-b1)//b0 if b0 else 0}% smaller)", out)


def v_encrypt(a):
    out = a.out or out_path(a.input, "encrypted")
    d = fitz.open(a.input)
    _save(d, out, encryption=fitz.PDF_ENCRYPT_AES_256,
           owner_pw=a.password, user_pw=a.password,
           permissions=int(fitz.PDF_PERM_ACCESSIBILITY | fitz.PDF_PERM_PRINT
                           | fitz.PDF_PERM_COPY))
    return done("encrypted (AES-256)", out)


def v_decrypt(a):
    out = a.out or out_path(a.input, "decrypted")
    d = fitz.open(a.input)
    if d.is_encrypted:
        d.authenticate(a.password)
    _save(d, out, encryption=fitz.PDF_ENCRYPT_NONE)  # strip encryption
    return done("decrypted", out)


def v_render(a):
    d = fitz.open(a.input)
    outdir = a.outdir or os.path.dirname(os.path.abspath(a.input)) or "."
    os.makedirs(outdir, exist_ok=True)
    stem = os.path.splitext(os.path.basename(a.input))[0]
    zoom = (a.dpi or 150) / 72.0
    mat = fitz.Matrix(zoom, zoom)
    written = []
    for p in parse_pages(a.pages, d.page_count):
        op = os.path.join(outdir, f"{stem}.p{p+1}.png")
        d[p].get_pixmap(matrix=mat).save(op); written.append(op)
    return done(f"rendered {len(written)} page(s) at {a.dpi or 150} DPI",
                "\n  ".join(written))


# ----------------------------------------------------------------------------- cli
def build_parser():
    ap = argparse.ArgumentParser(prog="pdf", description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    def add(name, fn):
        p = sub.add_parser(name); p.set_defaults(fn=fn); return p

    p = add("info", v_info); p.add_argument("input")
    p = add("text", v_text); p.add_argument("input"); p.add_argument("--pages")
    p = add("replace", v_replace)
    p.add_argument("input"); p.add_argument("old"); p.add_argument("new")
    p.add_argument("--pages"); p.add_argument("--align", default="keep",
                   choices=["keep", "left", "right", "center"])
    p.add_argument("--exact", action="store_true",
                   help="match only whole tokens (auto-on for numbers)")
    p.add_argument("--substring", action="store_true",
                   help="force naive substring matching (off by default)")
    p.add_argument("-o", "--out")
    p = add("cascade", v_cascade)
    p.add_argument("input"); p.add_argument("--delta", required=True,
                   help="amount to add to every value (e.g. 67000 or -1500)")
    p.add_argument("--values",
                   help="';'-separated figures to shift, e.g. '27.61;7,128.61;£7,110.00'"
                        " (omit when using --auto)")
    p.add_argument("--auto", action="store_true",
                   help="auto-detect the running-balance column + summary totals to "
                        "shift (excludes the opening balance); no need to list --values")
    p.add_argument("--detect", action="store_true",
                   help="preview what --auto would shift (prints a ready --values "
                        "command) without writing a file")
    p.add_argument("--pages"); p.add_argument("-o", "--out")
    p = add("addtext", v_addtext)
    for x in ("input",): p.add_argument(x)
    p.add_argument("page", type=int); p.add_argument("x", type=float)
    p.add_argument("y", type=float); p.add_argument("text")
    p.add_argument("--size", type=float, default=12); p.add_argument("--color")
    p.add_argument("--rotate", type=int, default=0); p.add_argument("-o", "--out")
    p = add("watermark", v_watermark)
    p.add_argument("input"); p.add_argument("text")
    p.add_argument("--opacity", type=float, default=0.15)
    p.add_argument("--size", type=float, default=72); p.add_argument("--color")
    p.add_argument("-o", "--out")
    p = add("redact", v_redact)
    p.add_argument("input"); p.add_argument("text"); p.add_argument("--pages")
    p.add_argument("-o", "--out")
    p = add("merge", v_merge); p.add_argument("output"); p.add_argument("inputs", nargs="+")
    p = add("split", v_split)
    p.add_argument("input"); p.add_argument("--every", type=int)
    p.add_argument("--ranges"); p.add_argument("--outdir")
    p = add("pages", v_pages)
    p.add_argument("input"); p.add_argument("--keep"); p.add_argument("--delete")
    p.add_argument("--order"); p.add_argument("-o", "--out")
    p = add("rotate", v_rotate)
    p.add_argument("input"); p.add_argument("degrees", type=int)
    p.add_argument("--pages"); p.add_argument("-o", "--out")
    p = add("image", v_image)
    p.add_argument("input"); p.add_argument("page", type=int); p.add_argument("imgfile")
    for x in ("x", "y", "w", "h"): p.add_argument(x, type=float)
    p.add_argument("-o", "--out")
    p = add("compress", v_compress); p.add_argument("input"); p.add_argument("-o", "--out")
    p = add("encrypt", v_encrypt); p.add_argument("input"); p.add_argument("password"); p.add_argument("-o", "--out")
    p = add("decrypt", v_decrypt); p.add_argument("input"); p.add_argument("password"); p.add_argument("-o", "--out")
    p = add("render", v_render)
    p.add_argument("input"); p.add_argument("--pages"); p.add_argument("--dpi", type=int)
    p.add_argument("--outdir")
    return ap


def main(argv=None):
    args = build_parser().parse_args(argv if argv is not None else sys.argv[1:])
    # "keep" alignment is resolved inside v_replace (right for numbers, left otherwise)
    try:
        return args.fn(args)
    except Exception as e:
        print(f"error: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
