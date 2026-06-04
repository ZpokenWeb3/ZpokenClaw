"""Acceptance tests mapped to brief §9.1–9.7. Run: uv run pytest -q"""
import hashlib
import json
import os
import subprocess
import sys

import pytest

HERE = os.path.dirname(__file__)
FIX = os.path.join(HERE, "fixtures")
sys.path.insert(0, os.path.dirname(HERE))

from pdfedit.inspect import inspect            # noqa: E402
from pdfedit.edit import edit                  # noqa: E402
from pdfedit.verify import verify              # noqa: E402
from pdfedit.fonts import CoverageError        # noqa: E402
from pdfedit.cascade.reconcile import reconcile  # noqa: E402
from pdfedit.cascade.propagate import propagate  # noqa: E402


@pytest.fixture(scope="session", autouse=True)
def fixtures():
    subprocess.run([sys.executable, os.path.join(HERE, "make_fixtures.py")],
                   check=True, capture_output=True)


def fx(name):
    return os.path.join(FIX, name)


# ---- Phase 1 ----------------------------------------------------------------

def test_91_happy_path(tmp_path):
    out = str(tmp_path / "o.pdf")
    cs = edit(fx("invoice_simple.pdf"), 1, "100.00", "250.00", out=out)
    assert cs["font_used"] == "FreeSans"          # original family reused
    assert cs["font_source"] in ("embedded", "system")
    assert cs["degraded"] is False
    v = verify(fx("invoice_simple.pdf"), out, 1, expect_new="250.00")
    assert v["ok"] is True
    assert v["checks"]["new_text_present"] is True
    assert v["checks"]["fallback_introduced"] == []   # no silent fallback
    assert os.path.exists(v["render_edited"]) and os.path.exists(v["render_orig"])


def test_92_coverage_gate_refuses():
    # digit-only embedded font, insert a letter -> must refuse (not substitute)
    with pytest.raises(CoverageError):
        edit(fx("missingglyph.pdf"), 1, "100.00", "10A.00", out="/tmp/never.pdf")


def test_92_fallback_is_opt_in_and_degraded(tmp_path):
    out = str(tmp_path / "fb.pdf")
    cs = edit(fx("missingglyph.pdf"), 1, "100.00", "250.00", out=out,
              allow_fallback=True)
    assert cs["degraded"] is True
    assert cs["font_source"] == "fallback"


def test_93_zero_match_refuses():
    with pytest.raises(ValueError):
        edit(fx("invoice_simple.pdf"), 1, "999.99", "1.00", out="/tmp/never.pdf")


def test_93_multi_match_refuses():
    with pytest.raises(ValueError) as e:
        edit(fx("multimatch.pdf"), 1, "100.00", "200.00", out="/tmp/never.pdf")
    assert "match" in str(e.value).lower()
    # but with --match it succeeds
    cs = edit(fx("multimatch.pdf"), 1, "100.00", "200.00", out="/tmp/mm_ok.pdf",
              match=2)
    assert cs["new"] == "200.00"


def test_94_original_untouched_and_changeset(tmp_path):
    src = fx("invoice_simple.pdf")
    before = hashlib.sha256(open(src, "rb").read()).hexdigest()
    out = str(tmp_path / "o.pdf")
    cs = edit(src, 1, "150.00", "175.00", out=out)
    after = hashlib.sha256(open(src, "rb").read()).hexdigest()
    assert before == after                         # source untouched (C4)
    assert os.path.exists(cs["changeset_path"])
    entries = json.load(open(cs["changeset_path"]))
    assert entries[-1]["old"] == "150.00" and entries[-1]["new"] == "175.00"


# ---- Phase 2 ----------------------------------------------------------------

def test_reconcile_simple_true():
    r = reconcile(fx("invoice_simple.pdf"))
    assert r["reconciles"] is True
    assert r["graph_summary"]["tax_rate_pct"] == 20.0
    assert r["graph_summary"]["total"] == 360.0


def test_95_cascade_propagates(tmp_path):
    out = str(tmp_path / "c.pdf")
    res = propagate(fx("invoice_simple.pdf"), "Widget A", 200, out=out)
    assert res["status"] == "ok"
    assert res["recomputed"] == {"subtotal": 400.0, "tax": 80.0,
                                 "tax_rate_pct": 20.0, "total": 480.0}
    assert res["post_edit_reconciles"] is True


def test_96_mixedtax_refused():
    r = reconcile(fx("invoice_mixedtax.pdf"))
    assert r["reconciles"] is False
    res = propagate(fx("invoice_mixedtax.pdf"), "Standard goods", 300,
                    out="/tmp/never.pdf")
    assert res["status"] == "refused"


def test_97_barcode_desync_warning(tmp_path):
    out = str(tmp_path / "b.pdf")
    cs = edit(fx("barcode_total.pdf"), 1, "100.00", "250.00", out=out)
    assert any("DESYNC" in w for w in cs["warnings"])


def test_inspect_reports_ambiguity():
    r = inspect(fx("multimatch.pdf"), 1, "100.00")
    assert r["status"] == "ambiguous"
    assert r["match_count"] == 3
