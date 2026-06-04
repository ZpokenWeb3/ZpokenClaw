"""Font acquisition + the Coverage Gate (the headline safety feature, §3.5/§6.3).

Why this module is more than "use the embedded font":
  * Born-digital PDFs embed only a SUBSET of glyphs, sometimes with degenerate
    glyph names ('glyph00001') and no ToUnicode. Re-inserting text with such a
    font renders correct shapes but produces text that cannot be extracted —
    the §3.8/§10 "no-ToUnicode -> search misfires" failure. We therefore do not
    trust a font just because it loads; we PROBE it (insert -> re-extract) and
    only accept fonts whose output round-trips.
  * The Coverage Gate (covers()) loads the candidate font and asserts its cmap
    contains every codepoint of the new text. MuPDF would otherwise silently
    substitute a universal fallback and ship the wrong glyph (§3.5).

Acquisition order (each candidate must pass BOTH the coverage gate and the
round-trip probe before it is accepted):
  1. embedded   - the font extracted from the PDF (true fidelity, §6.3a)
  2. system     - a FULL system font of the SAME FAMILY (same typeface, proper
                  cmap/ToUnicode -> faithful AND verifiable, §6.3b)
  3. fallback   - a standard font (Helvetica/Times/Courier), opt-in only,
                  degraded=True (§6.3c)
"""
from __future__ import annotations

import os
import tempfile
from dataclasses import dataclass, field

import fitz
from fontTools.ttLib import TTFont

SYSTEM_FONT_DIRS = [
    "/usr/share/fonts",
    os.path.expanduser("~/.fonts"),
    os.path.expanduser("~/.local/share/fonts"),
    # macOS
    "/System/Library/Fonts",
    "/Library/Fonts",
    os.path.expanduser("~/Library/Fonts"),
]

# Standard-14 family -> a concrete full system font that approximates it.
# Only used for the opt-in degraded fallback tier.
STANDARD_FALLBACKS = {
    "helvetica": ["FreeSans", "DejaVu Sans", "Arial", "Liberation Sans"],
    "arial": ["FreeSans", "DejaVu Sans", "Liberation Sans"],
    "times": ["FreeSerif", "DejaVu Serif", "Liberation Serif", "Times New Roman"],
    "times new roman": ["FreeSerif", "DejaVu Serif", "Liberation Serif"],
    "courier": ["FreeMono", "DejaVu Sans Mono", "Liberation Mono"],
}

# PyMuPDF span render-flag bits
FLAG_ITALIC = 1 << 1
FLAG_BOLD = 1 << 4


@dataclass
class FontChoice:
    fontfile: str          # path to a .ttf/.otf usable by insert_text
    family: str            # resolved family of the original embedded font
    font_source: str       # "embedded" | "system" | "fallback"
    degraded: bool = False
    covered: bool = True
    missing: list = field(default_factory=list)
    roundtrips: bool = True
    note: str = ""


def strip_subset_prefix(basefont: str) -> str:
    """'AAAAAA+FreeSans' -> 'FreeSans'. The 6-uppercase-letter '+' prefix marks
    a subset; the real /BaseFont is what follows."""
    pre, sep, rest = basefont.partition("+")
    if sep and len(pre) == 6 and pre.isalpha() and pre.isupper():
        return rest
    return basefont


import re as _re
_STYLE_SUFFIX = _re.compile(
    r"(bolditalic|boldoblique|bold|italic|oblique|regular|medium|light|"
    r"semibold|black|heavy|condensed|book)$", _re.I)


def family_of(basefont: str) -> str:
    """Best-effort family name: strip subset prefix and style suffixes, whether
    separated ('FreeSans-Bold') or glued ('FreeSansBold' -> 'FreeSans')."""
    name = strip_subset_prefix(basefont)
    name = name.replace("-", " ").replace(",", " ").replace("_", " ")
    drop = {"bold", "italic", "oblique", "regular", "mt", "ps", "medium",
            "light", "semibold", "book"}
    kept = []
    for tok in name.split():
        prev = None
        while prev != tok:
            prev = tok
            m = _STYLE_SUFFIX.search(tok)
            if m and m.start() > 0:  # keep something before the suffix
                tok = tok[:m.start()]
        if tok and tok.lower() not in drop:
            kept.append(tok)
    return " ".join(kept) if kept else strip_subset_prefix(basefont)


def font_codepoints(tt: TTFont) -> set[int]:
    """Union of every codepoint mapped by ANY cmap subtable.

    getBestCmap() only returns Unicode (3,1)/(0,x) tables and yields None for
    the (1,0) format-6 tables reportlab/many subsetters emit — so we must union
    all subtables ourselves."""
    cps: set[int] = set()
    try:
        for t in tt["cmap"].tables:
            cps.update(t.cmap.keys())
    except Exception:
        pass
    return cps


def covers(fontfile: str, text: str) -> tuple[bool, list[str]]:
    """Coverage Gate: does `fontfile`'s cmap contain every codepoint of `text`?
    Returns (ok, missing_chars). Spaces are always considered covered."""
    try:
        tt = TTFont(fontfile, fontNumber=0, lazy=True)
    except Exception:
        return False, list(dict.fromkeys(text))
    cps = font_codepoints(tt)
    missing = [c for c in dict.fromkeys(text) if c != " " and ord(c) not in cps]
    return (len(missing) == 0), missing


def font_roundtrips(fontfile: str, text: str) -> bool:
    """Insert `text` with `fontfile` into a scratch page and confirm it extracts
    back identically. Catches the no-ToUnicode failure BEFORE we touch the real
    document."""
    try:
        d = fitz.open()
        pg = d.new_page()
        pg.insert_text((72, 72), text, fontname="probe", fontfile=fontfile, fontsize=12)
        buf = d.tobytes(garbage=4, deflate=True, clean=True)
        d.close()
        d2 = fitz.open("pdf", buf)
        got = d2[0].get_text("text")
        d2.close()
        return text in got
    except Exception:
        return False


def extract_embedded(doc: fitz.Document, page: fitz.Page, span_font: str):
    """Extract the embedded font whose /BaseFont matches the span's font.
    Returns a path to a temp font file, or None if not embedded / no glyf data."""
    target = strip_subset_prefix(span_font)
    for f in page.get_fonts(full=True):
        xref, ext, ftype, basefont = f[0], f[1], f[2], f[3]
        if strip_subset_prefix(basefont) != target:
            continue
        try:
            name, fext, ftype2, content = doc.extract_font(xref)
        except Exception:
            continue
        if not content or fext in ("n/a", "", None):
            continue  # not actually embedded (e.g. standard-14 Type1)
        fd, path = tempfile.mkstemp(suffix="." + fext, prefix="pdfedit_emb_")
        os.write(fd, content)
        os.close(fd)
        return path
    return None


_SYS_INDEX: list[tuple[str, str, str]] | None = None  # (family_lower, subfamily_lower, path)


def _index_system_fonts() -> list[tuple[str, str, str]]:
    global _SYS_INDEX
    if _SYS_INDEX is not None:
        return _SYS_INDEX
    idx: list[tuple[str, str, str]] = []
    for d in SYSTEM_FONT_DIRS:
        if not os.path.isdir(d):
            continue
        for root, _, files in os.walk(d):
            for fn in files:
                if not fn.lower().endswith((".ttf", ".otf")):
                    continue
                path = os.path.join(root, fn)
                try:
                    tt = TTFont(path, fontNumber=0, lazy=True)
                    nm = tt["name"]
                    fam = nm.getDebugName(16) or nm.getDebugName(1) or ""
                    sub = nm.getDebugName(17) or nm.getDebugName(2) or ""
                except Exception:
                    fam, sub = os.path.splitext(fn)[0], ""
                idx.append((fam.lower().strip(), sub.lower().strip(), path))
    _SYS_INDEX = idx
    return idx


def _style_score(sub: str, want_bold: bool, want_italic: bool) -> int:
    sub = sub.lower()
    has_bold = "bold" in sub
    has_ital = "italic" in sub or "oblique" in sub
    return -(abs(int(has_bold) - int(want_bold)) + abs(int(has_ital) - int(want_italic)))


def find_system_font(family: str, want_bold=False, want_italic=False):
    """Find a FULL system font of `family`, preferring the matching style."""
    fam = family.lower().strip()
    fam_compact = fam.replace(" ", "")
    cands = []
    for f_fam, f_sub, path in _index_system_fonts():
        if f_fam == fam or f_fam.replace(" ", "") == fam_compact:
            cands.append((f_sub, path))
    if not cands:
        return None
    cands.sort(key=lambda c: _style_score(c[0], want_bold, want_italic), reverse=True)
    return cands[0][1]


def acquire(doc, page, span, new_text, allow_fallback=False) -> FontChoice:
    """Pick the best font to insert `new_text` with. Each candidate must pass
    the Coverage Gate AND round-trip; the first that does wins. If none does,
    raise CoverageError (refuse rather than guess, C5)."""
    span_font = span["font"]
    flags = span.get("flags", 0)
    want_bold = bool(flags & FLAG_BOLD) or "bold" in span_font.lower()
    want_italic = bool(flags & FLAG_ITALIC) or any(
        w in span_font.lower() for w in ("italic", "oblique"))
    family = family_of(span_font)

    attempts: list[str] = []

    # Tier 1: the embedded font itself.
    emb = extract_embedded(doc, page, span_font)
    if emb:
        ok, missing = covers(emb, new_text)
        if not ok:
            attempts.append(f"embedded: missing glyphs {missing}")
        elif not font_roundtrips(emb, new_text):
            attempts.append("embedded: covers glyphs but text not extractable "
                            "(no ToUnicode); trying same-family full font")
        else:
            return FontChoice(emb, family, "embedded", covered=True,
                              note="embedded font reused (true fidelity)")

    # Tier 2: a full system font of the SAME FAMILY (same typeface).
    sysfp = find_system_font(family, want_bold, want_italic)
    if sysfp:
        ok, missing = covers(sysfp, new_text)
        if not ok:
            attempts.append(f"system {family}: missing glyphs {missing}")
        elif not font_roundtrips(sysfp, new_text):
            attempts.append(f"system {family}: not extractable")
        else:
            return FontChoice(sysfp, family, "system", covered=True,
                              note=f"matched full system font of family '{family}'")

    # Tier 3: opt-in standard fallback (degraded).
    if allow_fallback:
        for std_key, fams in STANDARD_FALLBACKS.items():
            for cand_fam in fams:
                fp = find_system_font(cand_fam, want_bold, want_italic)
                if not fp:
                    continue
                ok, missing = covers(fp, new_text)
                if ok and font_roundtrips(fp, new_text):
                    return FontChoice(fp, family, "fallback", degraded=True,
                                      covered=True,
                                      note=f"DEGRADED: used standard fallback "
                                           f"'{cand_fam}' (original family "
                                           f"'{family}' unavailable)")

    raise CoverageError(
        f"Cannot insert {new_text!r} without silent substitution. "
        f"Original font family: {family!r}. Attempts: " + "; ".join(attempts or ["none"]) +
        (". Re-run with --allow-fallback to permit a degraded standard font."
         if not allow_fallback else ".")
    )


class CoverageError(Exception):
    """Raised when no available font can render the new text without a silent
    fallback substitution. This is a SUCCESS of the safety design (C5)."""
