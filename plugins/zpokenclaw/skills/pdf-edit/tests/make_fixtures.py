"""Generate born-digital PDF fixtures for pdfedit tests.

All fixtures embed a real TrueType font (FreeSans) as a SUBSET — exactly the
realistic born-digital case the skill targets. One fixture embeds a custom
digit-only font with a unique family name to exercise the Coverage Gate
refusal path (no matching system family exists to recover from).
"""
import os
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.graphics.barcode import code128
from fontTools.ttLib import TTFont as FTFont
from fontTools.subset import Subsetter, Options

HERE = os.path.dirname(__file__)
FIX = os.path.join(HERE, "fixtures")
os.makedirs(FIX, exist_ok=True)

FREESANS = "/usr/share/fonts/truetype/freefont/FreeSans.ttf"
FREESANS_BOLD = "/usr/share/fonts/truetype/freefont/FreeSansBold.ttf"


def _make_digit_only_font(dst):
    """Subset FreeSans to digits/punct only and rename family -> 'OnlyDigits'
    so the system-font tier finds NO matching family (forces refusal)."""
    ft = FTFont(FREESANS)
    ss = Subsetter(options=Options())
    ss.populate(unicodes=[ord(c) for c in "0123456789.,$ -"])
    ss.subset(ft)
    for rec in ft["name"].names:
        if rec.nameID in (1, 4, 6, 16):
            rec.string = "OnlyDigits" if rec.nameID != 6 else "OnlyDigits-Regular"
    ft.save(dst)
    return dst


def _register():
    pdfmetrics.registerFont(TTFont("FreeSans", FREESANS))
    pdfmetrics.registerFont(TTFont("FreeSansB", FREESANS_BOLD))
    od = os.path.join(FIX, "_onlydigits.ttf")
    _make_digit_only_font(od)
    pdfmetrics.registerFont(TTFont("OnlyDigits", od))


def _money(x):
    return f"{x:,.2f}"


def invoice_simple():
    """Clean invoice that reconciles: qty*price=line, sum=subtotal,
    tax=subtotal*0.20, total=subtotal+tax. Embedded FreeSans subset."""
    path = os.path.join(FIX, "invoice_simple.pdf")
    c = canvas.Canvas(path, pagesize=A4)
    w, h = A4
    # amounts chosen unique (100/150/50) so a single target is unambiguous
    items = [("Widget A", 4, 25.00), ("Gadget B", 3, 50.00), ("Cable C", 10, 5.00)]
    y = h - 80
    c.setFont("FreeSansB", 16); c.drawString(60, y, "ACME INVOICE #4471"); y -= 40
    c.setFont("FreeSansB", 10)
    c.drawString(60, y, "Item"); c.drawString(250, y, "Qty")
    c.drawRightString(420, y, "Price"); c.drawRightString(520, y, "Amount"); y -= 18
    c.setFont("FreeSans", 10)
    subtotal = 0.0
    for name, qty, price in items:
        line = qty * price
        subtotal += line
        c.drawString(60, y, name)
        c.drawString(250, y, str(qty))
        c.drawRightString(420, y, _money(price))
        c.drawRightString(520, y, _money(line))
        y -= 16
    tax = round(subtotal * 0.20, 2)
    total = round(subtotal + tax, 2)
    y -= 10
    c.drawRightString(420, y, "Subtotal:"); c.drawRightString(520, y, _money(subtotal)); y -= 16
    c.drawRightString(420, y, "Tax (20%):"); c.drawRightString(520, y, _money(tax)); y -= 16
    c.setFont("FreeSansB", 10)
    c.drawRightString(420, y, "TOTAL:"); c.drawRightString(520, y, _money(total))
    c.save()
    return path


def invoice_mixedtax():
    """Two different tax rates applied -> does NOT reconcile under the
    single-rate hypothesis. Cascade must refuse."""
    path = os.path.join(FIX, "invoice_mixedtax.pdf")
    c = canvas.Canvas(path, pagesize=A4)
    w, h = A4
    y = h - 80
    c.setFont("FreeSansB", 14); c.drawString(60, y, "MIXED-RATE INVOICE"); y -= 36
    c.setFont("FreeSans", 10)
    # line1 taxed 20%, line2 taxed 7% -> aggregate tax not a single rate of subtotal
    c.drawString(60, y, "Standard goods"); c.drawRightString(520, y, _money(100.00)); y -= 16
    c.drawString(60, y, "Reduced goods"); c.drawRightString(520, y, _money(100.00)); y -= 24
    subtotal = 200.00
    tax = round(100 * 0.20 + 100 * 0.07, 2)  # 27.00, not 20% or 7% of 200
    total = subtotal + tax
    c.drawRightString(420, y, "Subtotal:"); c.drawRightString(520, y, _money(subtotal)); y -= 16
    c.drawRightString(420, y, "Tax (mixed):"); c.drawRightString(520, y, _money(tax)); y -= 16
    c.drawRightString(420, y, "TOTAL:"); c.drawRightString(520, y, _money(total))
    c.save()
    return path


def multimatch():
    """The number '100.00' appears three times -> inspect/edit must refuse
    without disambiguation."""
    path = os.path.join(FIX, "multimatch.pdf")
    c = canvas.Canvas(path, pagesize=A4)
    w, h = A4
    y = h - 80
    c.setFont("FreeSans", 11)
    for label in ("Alpha", "Beta", "Gamma"):
        c.drawString(60, y, label)
        c.drawRightString(520, y, _money(100.00))
        y -= 18
    c.save()
    return path


def missingglyph():
    """Embedded digit-only custom font (family 'OnlyDigits'). Editing a digit
    string to introduce a LETTER must be refused: the embedded font lacks the
    glyph and no system font of family 'OnlyDigits' exists to recover from."""
    path = os.path.join(FIX, "missingglyph.pdf")
    c = canvas.Canvas(path, pagesize=A4)
    w, h = A4
    y = h - 80
    c.setFont("OnlyDigits", 14)
    c.drawString(60, y, "100.00")
    c.save()
    return path


def barcode_total():
    """Invoice whose Code128 barcode ENCODES the total amount. Editing the
    printed total must warn that the barcode now desyncs (out of scope)."""
    path = os.path.join(FIX, "barcode_total.pdf")
    c = canvas.Canvas(path, pagesize=A4)
    w, h = A4
    y = h - 80
    c.setFont("FreeSansB", 14); c.drawString(60, y, "INVOICE WITH BARCODE"); y -= 40
    c.setFont("FreeSans", 11)
    c.drawString(60, y, "Amount due:")
    c.drawRightString(520, y, _money(100.00)); y -= 40
    bc = code128.Code128("100.00", barHeight=40, barWidth=1.0)
    bc.drawOn(c, 60, y - 40)
    c.save()
    return path


if __name__ == "__main__":
    _register()
    for fn in (invoice_simple, invoice_mixedtax, multimatch, missingglyph, barcode_total):
        p = fn()
        print("wrote", os.path.relpath(p, HERE), os.path.getsize(p), "bytes")
