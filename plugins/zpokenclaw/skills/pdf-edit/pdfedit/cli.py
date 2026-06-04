"""pdfedit CLI — local, font-preserving PDF number/text editor.

Subcommands (always run inspect -> edit -> verify):
  inspect <file> <page> "<text>"
  edit    <file> <page> "<old>" "<new>" [--align right|left|center] [--out P] [--match N] [--allow-fallback]
  verify  <orig> <edited> <page> [--expect "<new>"]
Phase 2 (arithmetic cascade):
  model     <file>
  reconcile <file>
  propagate <file> "<target>" <new-value> [--out P]

All commands print JSON to stdout. Exit codes: 0 ok, 1 verify failed, 2 refusal/error.
Page numbers are 1-based.
"""
from __future__ import annotations

import argparse
import json
import sys


def _print(obj):
    print(json.dumps(obj, indent=2, default=str))


def main(argv=None):
    argv = argv if argv is not None else sys.argv[1:]
    ap = argparse.ArgumentParser(prog="pdfedit", description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("inspect", help="read-only pre-flight")
    p.add_argument("file"); p.add_argument("page", type=int); p.add_argument("text")

    p = sub.add_parser("edit", help="redact + coverage-gated reinsert")
    p.add_argument("file"); p.add_argument("page", type=int)
    p.add_argument("old"); p.add_argument("new")
    p.add_argument("--align", choices=["right", "left", "center"], default="right")
    p.add_argument("--out", default=None)
    p.add_argument("--match", type=int, default=None, help="1-based occurrence index")
    p.add_argument("--allow-fallback", action="store_true",
                   help="permit a degraded standard font if no family match")

    p = sub.add_parser("verify", help="post-edit proof")
    p.add_argument("orig"); p.add_argument("edited"); p.add_argument("page", type=int)
    p.add_argument("--expect", default=None)

    p = sub.add_parser("model", help="[phase2] extract numbers + structure")
    p.add_argument("file")
    p = sub.add_parser("reconcile", help="[phase2] verify the arithmetic graph (trust gate)")
    p.add_argument("file")
    p = sub.add_parser("propagate", help="[phase2] cascade a number change through the verified graph")
    p.add_argument("file"); p.add_argument("target"); p.add_argument("value")
    p.add_argument("--out", default=None)
    p.add_argument("--allow-fallback", action="store_true")

    args = ap.parse_args(argv)

    try:
        if args.cmd == "inspect":
            from .inspect import inspect
            res = inspect(args.file, args.page, args.text)
            _print(res)
            return 0 if res["status"] == "ok" else 2

        if args.cmd == "edit":
            from .edit import edit
            res = edit(args.file, args.page, args.old, args.new, align=args.align,
                       out=args.out, match=args.match, allow_fallback=args.allow_fallback)
            _print(res)
            return 0

        if args.cmd == "verify":
            from .verify import verify
            res = verify(args.orig, args.edited, args.page, expect_new=args.expect)
            _print(res)
            return 0 if res["ok"] else 1

        if args.cmd == "model":
            from .cascade.model import model
            _print(model(args.file)); return 0

        if args.cmd == "reconcile":
            from .cascade.reconcile import reconcile
            res = reconcile(args.file)
            _print(res)
            return 0 if res["reconciles"] else 2

        if args.cmd == "propagate":
            from .cascade.propagate import propagate
            res = propagate(args.file, args.target, args.value, out=args.out,
                            allow_fallback=args.allow_fallback)
            _print(res)
            return 0 if res.get("status") == "ok" else 2

    except Exception as e:
        _print({"status": "refused", "error": str(e), "type": type(e).__name__})
        return 2


if __name__ == "__main__":
    sys.exit(main())
