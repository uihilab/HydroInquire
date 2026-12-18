"""summarize.py - Table 3: results.csv, table-4-2.md and equivalence.md, and their checks.

    python summarize.py            # write the files
    python summarize.py --check    # also check them, and exit 1 if a check fails

The checks: every answer is within 1e-5 of HydroInquire's, every query has all its
runs, and the caches were empty before each run. Client and network-card byte
counts that differ by more than 10% are listed.

Reads raw/<tool>-<id>-r<n>.json (and ...-build-r<n>.json) and writes next to raw/.
Tools whose baseline script does not exist are reported as "missing", not as errors.
"""
from __future__ import annotations

import argparse
import ast
import csv
import json
import math
import os
import statistics
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from harness import measure  # noqa: E402

RAW = measure.RAW_DIR
OUT = RAW.parent
BASELINES_DIR = Path(os.environ.get("BENCH_BASELINES_DIR", HERE / "baselines"))
TOOLS = ["hydroinquire", "xarray_zarr", "herbie_grib2", "kerchunk_virtual"]
TITLES = {"hydroinquire": "HydroInquire", "xarray_zarr": "xarray + Zarr", "herbie_grib2": "Herbie (GRIB2)",
          "kerchunk_virtual": "Kerchunk / VirtualiZarr"}
RTOL = 1e-5
NIC_TOL = 0.10


def load_runs():
    runs = []
    for f in sorted(RAW.glob("*-r[0-9]*.json")):
        if f.name.startswith(("resolved-", "run-meta")):
            continue
        try:
            r = json.loads(f.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            continue
        if r.get("schema") != measure.SCHEMA or r.get("round") is None:
            continue
        if f.stem.endswith("smoke") or "smoke" in f.stem:
            continue
        runs.append(r)
    return runs


def norm(r):
    """One flat row per run, the same fields for HydroInquire and for baselines."""
    tool = r["tool"]
    outer = r.get("outer", {})
    row = {"tool": tool, "id": r["id"], "round": r["round"], "phase": r.get("phase", "query"),
           "ok": bool(r.get("ok")), "error": r.get("error")}
    if tool == "hydroinquire":
        m, e, t = r.get("measured", {}), r.get("estimate", {}), r.get("time", {})
        row.update(
            client_bytes=m.get("bytes_compressed"),
            nic_bytes=outer.get("nic_recv_delta_bytes"),
            wall_ms=(t.get("wall_ms", 0) + t.get("module_import_ms", 0)) if t else None,
            process_wall_ms=outer.get("wall_ms"),
            peak_bytes=r.get("peak_rss_bytes"),
            chunks_est=e.get("chunks"), chunks_meas=m.get("chunks"),
            bytes_est=e.get("bytes_compressed"), seconds_est=e.get("seconds"),
            cost_known_before=True,
        )
    else:
        t = r.get("time", {})
        row.update(
            client_bytes=r.get("client_http_bytes"),
            nic_bytes=r.get("nic_recv_delta_bytes", outer.get("nic_recv_delta_bytes")),
            wall_ms=t.get("wall_ms"), process_wall_ms=outer.get("wall_ms"),
            peak_bytes=r.get("peak_wset_bytes"),
            cost_known_before=False,
        )
    row["answer"] = r.get("answer")
    row["caches_start"] = r.get("caches_entries_at_start_checked", r.get("caches_entries_at_start"))
    return row


def count_loc(tool, qid):
    """Non-blank, non-comment lines of query_<id> plus the helper_* functions it uses."""
    path = BASELINES_DIR / f"{tool}.py"
    if not path.exists():
        return None
    src = path.read_text(encoding="utf-8")
    tree = ast.parse(src)
    funcs = {n.name: n for n in tree.body if isinstance(n, ast.FunctionDef)}
    entry = funcs.get(f"query_{qid}")
    if entry is None:
        return None
    seen, stack = set(), [entry]
    while stack:
        fn = stack.pop()
        if fn.name in seen:
            continue
        seen.add(fn.name)
        for n in ast.walk(fn):
            if isinstance(n, ast.Name) and n.id.startswith("helper_") and n.id in funcs:
                stack.append(funcs[n.id])
    lines = src.splitlines()
    total = 0
    for name in seen:
        fn = funcs[name]
        doc = None
        if fn.body and isinstance(fn.body[0], ast.Expr) and isinstance(getattr(fn.body[0], "value", None), ast.Constant) \
                and isinstance(fn.body[0].value.value, str):
            doc = (fn.body[0].lineno, fn.body[0].end_lineno)
        for i in range(fn.lineno, fn.end_lineno + 1):
            if doc and doc[0] <= i <= doc[1]:
                continue
            s = lines[i - 1].strip()
            if s and not s.startswith("#"):
                total += 1
    return total


def med_range(vals):
    vals = [v for v in vals if v is not None]
    if not vals:
        return None
    return statistics.median(vals), min(vals), max(vals)


def fmt(mr, scale, nd=1):
    if mr is None:
        return "n/a"
    m, lo, hi = mr
    if len(set((round(m / scale, nd), round(lo / scale, nd), round(hi / scale, nd)))) == 1:
        return f"{m / scale:.{nd}f}"
    return f"{m / scale:.{nd}f} ({lo / scale:.{nd}f}-{hi / scale:.{nd}f})"


def compare_answers(a, b):
    """(ok, max_rel_err, why). a = reference (HydroInquire), b = candidate."""
    if a is None or b is None:
        return False, None, "no answer"
    ua, ub = a.get("units"), b.get("units")
    unit_note = "" if (ua == ub or ua is None or ub is None) else f"units differ ({ua} vs {ub}); "
    if a.get("value") is not None or b.get("value") is not None:
        x, y = a.get("value"), b.get("value")
        if x is None or y is None:
            return False, None, unit_note + "scalar vs map"
        err = abs(x - y) / max(abs(x), abs(y), 1e-30)
        return (math.isclose(x, y, rel_tol=RTOL, abs_tol=1e-9) and not unit_note), err, unit_note
    # per-cell maps
    va, vb = a.get("values"), b.get("values")
    if va is not None and vb is not None and a.get("shape") == b.get("shape"):
        worst = 0.0
        for x, y in zip(va, vb):
            if x is None and y is None:
                continue
            if x is None or y is None:
                return False, None, unit_note + "NaN/valid mismatch in the map"
            if not math.isclose(x, y, rel_tol=RTOL, abs_tol=1e-9):
                worst = max(worst, abs(x - y) / max(abs(x), abs(y), 1e-30))
        return (worst == 0.0 and not unit_note), worst, unit_note
    sa, sb = a.get("summary"), b.get("summary")
    if sa and sb:
        if sa["count"] != sb["count"]:
            return False, None, unit_note + f"cell count {sa['count']} vs {sb['count']}"
        worst = max(abs(sa[k] - sb[k]) / max(abs(sa[k]), abs(sb[k]), 1e-30) for k in ("min", "max", "mean"))
        return (worst <= RTOL and not unit_note), worst, unit_note
    return False, None, unit_note + "maps not comparable (shape/values missing)"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--rounds", type=int, default=3)
    a = ap.parse_args()

    spec = {q["id"]: q for q in json.loads((HERE / "queries.json").read_text(encoding="utf-8"))["queries"]}
    rows = [norm(r) for r in load_runs()]
    query_rows = [r for r in rows if r["phase"] == "query"]
    build_rows = [r for r in rows if r["phase"] == "reference_build"]
    present = {t: (t == "hydroinquire" or (BASELINES_DIR / f"{t}.py").exists()) for t in TOOLS}
    missing = [t for t in TOOLS if not present[t]]

    # ---- results.csv -----------------------------------------------------
    OUT.mkdir(parents=True, exist_ok=True)
    cols = ["tool", "id", "phase", "round", "ok", "client_bytes", "nic_bytes", "wall_ms", "process_wall_ms",
            "peak_bytes", "chunks_est", "chunks_meas", "bytes_est", "seconds_est", "cost_known_before", "error"]
    with open(OUT / "results.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=cols, extrasaction="ignore")
        w.writeheader()
        for r in sorted(rows, key=lambda r: (r["id"], r["tool"], r["phase"], r["round"])):
            w.writerow(r)

    # ---- grouping --------------------------------------------------------
    cells = {}
    for r in query_rows:
        cells.setdefault((r["id"], r["tool"]), []).append(r)

    # ---- equivalence -----------------------------------------------------
    eq_lines, eq_fail = [], []
    n_pairs = 0
    ref = {}
    for qid in spec:
        irq = [r for r in cells.get((qid, "hydroinquire"), []) if r["ok"]]
        if not irq:
            eq_lines.append(f"- {qid}: no HydroInquire answer (cannot gate)")
            eq_fail.append(f"{qid}: no HydroInquire answer")
            continue
        ref[qid] = irq[0]["answer"]
        for r in irq[1:]:                                      # HydroInquire must agree with itself
            ok, err, why = compare_answers(ref[qid], r["answer"])
            if not ok:
                eq_fail.append(f"{qid} hydroinquire r{r['round']} differs from hydroinquire r{irq[0]['round']} ({why or err})")
        for tool in spec[qid]["tools"]:
            if tool == "hydroinquire" or not present[tool]:
                continue
            for r in cells.get((qid, tool), []):
                n_pairs += 1
                if not r["ok"]:
                    eq_fail.append(f"{qid} {tool} r{r['round']}: run failed: {str(r['error'])[:120]}")
                    eq_lines.append(f"- {qid} {tool} r{r['round']}: FAILED RUN")
                    continue
                ok, err, why = compare_answers(ref[qid], r["answer"])
                eq_lines.append(f"- {qid} {tool} r{r['round']}: {'OK' if ok else 'MISMATCH'}"
                                f" max rel err {err if err is not None else 'n/a'} {why}")
                if not ok:
                    eq_fail.append(f"{qid} {tool} r{r['round']} mismatch ({why or err})")

    # ---- runs n=3 --------------------------------------------------------
    run_fail = []
    for qid, q in spec.items():
        for tool in q["tools"]:
            if not present[tool]:
                continue
            n_ok = len([r for r in cells.get((qid, tool), []) if r["ok"]])
            if n_ok != a.rounds:
                run_fail.append(f"{qid} {tool}: n={n_ok} ok runs (expected {a.rounds})")
            if tool == "kerchunk_virtual":
                nb = len([r for r in build_rows if r["id"] == qid and r["tool"] == tool and r["ok"]])
                if nb != a.rounds:
                    run_fail.append(f"{qid} {tool} build: n={nb} (expected {a.rounds})")
    cache_fail = [f"{r['tool']} {r['id']} r{r['round']} {r['phase']}: caches {r['caches_start']}"
                  for r in rows if r["caches_start"] and any(v != 0 for v in r["caches_start"].values())]
    cache_unlogged = [f"{r['tool']} {r['id']} r{r['round']}" for r in rows
                      if r["tool"] != "hydroinquire" and r["caches_start"] is None]

    # ---- bytes: client vs NIC -------------------------------------------
    byte_flags = []
    for r in rows:
        if not r["ok"] or not r["client_bytes"] or not r["nic_bytes"]:
            continue
        ratio = r["nic_bytes"] / r["client_bytes"]
        if abs(ratio - 1) > NIC_TOL:
            byte_flags.append(f"{r['tool']} {r['id']} r{r['round']} {r['phase']}: "
                              f"client {r['client_bytes']/1e6:.2f} MB vs NIC {r['nic_bytes']/1e6:.2f} MB (x{ratio:.2f})")

    # ---- table-4-2.md ------------------------------------------------------
    md = ["# Table 4.2 - HydroInquire against expert cloud-native access", "",
          "Median (min-max) of three cold runs, fresh process each. Bytes are HTTP body bytes counted at the "
          "client (HydroInquire: compressed chunk/message bytes its reader reports). Time is from the start of the "
          "work to the answer (imports and store opening included). Memory is the peak working set of the "
          "process. Lines of code are the non-blank, non-comment lines of the query's function "
          "(HydroInquire: the question's word count, 0 lines).", "",
          "| Query | Tool | Bytes fetched (MB) | Time (s) | Peak memory (MB) | Lines of code | Cost stated before reading | n |",
          "|---|---|---|---|---|---|---|---|"]
    for qid, q in spec.items():
        for tool in q["tools"]:
            rs = [r for r in cells.get((qid, tool), []) if r["ok"]]
            if not present[tool]:
                md.append(f"| {qid} {q['table3']} | {TITLES[tool]} | missing | missing | missing | missing | - | 0 |")
                continue
            if not rs:
                md.append(f"| {qid} {q['table3']} | {TITLES[tool]} | no ok run | | | | | 0 |")
                continue
            loc = f"0 ({len(q['question'].split())} words)" if tool == "hydroinquire" else str(count_loc(tool, qid))
            known = "yes" if tool == "hydroinquire" else "no"
            md.append(f"| {qid} {q['table3']} | {TITLES[tool]} | {fmt(med_range([r['client_bytes'] for r in rs]), 1e6)} | "
                      f"{fmt(med_range([r['wall_ms'] for r in rs]), 1e3, 2)} | "
                      f"{fmt(med_range([r['peak_bytes'] for r in rs]), 1e6, 0)} | {loc} | {known} | {len(rs)} |")
        irq = [r for r in cells.get((qid, "hydroinquire"), []) if r["ok"]]
        if irq:
            e = irq[0]
            md.append(f"| | HydroInquire estimate before reading | {e['bytes_est']/1e6:.1f} | {e['seconds_est']:.1f} | | | "
                      f"{e['chunks_est']} chunks est. / {e['chunks_meas']} read | |")
    if build_rows:
        md += ["", "## Kerchunk / VirtualiZarr reference building (one-off, not part of the query read)", "",
               "| Query | Build time (s) | Bytes fetched (MB) | Peak memory (MB) | n |", "|---|---|---|---|---|"]
        for qid in spec:
            rs = [r for r in build_rows if r["id"] == qid and r["ok"]]
            if rs:
                md.append(f"| {qid} | {fmt(med_range([r['wall_ms'] for r in rs]), 1e3, 2)} | "
                          f"{fmt(med_range([r['client_bytes'] for r in rs]), 1e6)} | "
                          f"{fmt(med_range([r['peak_bytes'] for r in rs]), 1e6, 0)} | {len(rs)} |")
    if missing:
        md += ["", f"Tools with no baseline script yet: {', '.join(missing)}."]
    (OUT / "table-4-2.md").write_text("\n".join(md) + "\n", encoding="utf-8")

    (OUT / "equivalence.md").write_text(
        "# Equivalence report\n\nReference: HydroInquire's answer. Tolerance: relative 1e-5.\n\n"
        + ("\n".join(eq_lines) if eq_lines else "(no baseline runs yet)") + "\n", encoding="utf-8")

    print(f"wrote {OUT / 'results.csv'}, {OUT / 'table-4-2.md'}, {OUT / 'equivalence.md'}")
    if missing:
        print("missing tools: " + ", ".join(missing))

    if a.check:
        bad = False
        if eq_fail or n_pairs == 0:
            bad = True
            print(f"equivalence: FAIL ({n_pairs} baseline runs compared)" if n_pairs else
                  "equivalence: not checked, no baseline runs exist yet")
            for x in eq_fail:
                print("  - " + x)
        else:
            print(f"equivalence: {len(spec)} queries x tools, all within 1e-5 ({n_pairs} baseline runs compared)")
        if run_fail:
            bad = True
            print("runs: FAIL")
            for x in run_fail:
                print("  - " + x)
        else:
            print(f"runs: every cell n={a.rounds}")
        if cache_fail or cache_unlogged:
            bad = True
            print("caches: FAIL")
            for x in cache_fail + [f"{u}: cache state not logged" for u in cache_unlogged]:
                print("  - " + x)
        else:
            print(f"caches: empty before each of {len(rows)} runs (logged)")
        if byte_flags:
            print(f"bytes: {len(byte_flags)} run(s) flagged (client vs NIC differ by more than {NIC_TOL:.0%})")
            for x in byte_flags:
                print("  - " + x)
        else:
            print("bytes: client vs NIC within 10% for every run")
        sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
