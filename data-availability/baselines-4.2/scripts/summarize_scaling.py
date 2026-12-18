"""summarize_scaling.py - Figure 8: scaling.csv, table-scaling.md, decisions.md and equivalence-scaling.md, and their checks.

    python summarize_scaling.py --out-dir <folder> [--check]

Reads raw/<tool>-<id>-r<n>.json, raw/estimate-<tool>-<id>.json and raw/decisions.jsonl and writes
next to raw/. --check prints four checks and exits 1 if one of the first three fails:
  1. every run, and every estimate of a query not run, is under the size and time cap
  2. every baseline answer is within 1e-5 of HydroInquire's
  3. 3 runs for windows up to one month, 1 run for longer ones
  4. the extrapolation error for the 1-year queries that were measured
"""
from __future__ import annotations

import argparse
import csv
import json
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent


def _early_env():
    if "--out-dir" in sys.argv:
        d = Path(sys.argv[sys.argv.index("--out-dir") + 1]).resolve()
        os.environ["BENCH_RAW_DIR"] = str(d / "raw")
        os.environ["BENCH_WORK_DIR"] = str(d / "work")
    if "BENCH_RAW_DIR" not in os.environ:
        sys.exit("pass --out-dir or set BENCH_RAW_DIR")
    os.environ.setdefault("PYTHONUTF8", "1")


_early_env()
sys.path.insert(0, str(HERE))
import scaling_lib as sl  # noqa: E402
import summarize  # noqa: E402
import run_scaling as rs  # noqa: E402
from harness import measure  # noqa: E402

RAW = measure.RAW_DIR
OUT = RAW.parent
TITLES = summarize.TITLES


def mb(x, nd=1):
    return "n/a" if x is None else f"{x / 1e6:.{nd}f}"


def secs(x, nd=1):
    return "n/a" if x is None else f"{x:.{nd}f}"


def ranges(tool, cid):
    q = [r for r in rs._load(f"{tool}-{cid}-r[0-9]*.json") if r["ok"] and r["phase"] == "query"]
    t = [r["wall_ms"] / 1e3 for r in q]
    if tool == "kerchunk_virtual":     # build + query of the same round
        b = {r["round"]: r for r in rs._load(f"{tool}-{cid}-build-r[0-9]*.json") if r["ok"]}
        t = [(b[r["round"]]["wall_ms"] + r["wall_ms"]) / 1e3 for r in q if r["round"] in b]
    return (min(t), max(t)) if t else (None, None), q


def build_rows(spec):
    rows = []
    for arch in sl.ARCHES:
        for w in sl.WINDOWS:
            cid = sl.cell_id(arch, w)
            cell = spec[cid]
            for tool in cell["tools"]:
                base = {"archive": arch, "window": w, "days": cell["scaling"]["days"], "id": cid, "tool": tool}
                m = rs.measured_window(tool, cid, cell, arch)
                est_f = RAW / f"estimate-{tool}-{cid}.json"
                if m:
                    (lo, hi), q = ranges(tool, cid)
                    row = base | {"status": "measured", "n": m["n"], "units": m["units"], "time_s": m["time_s"],
                                  "time_min_s": lo, "time_max_s": hi, "client_bytes": m["client"],
                                  "wire_bytes": m["wire"], "build_time_s": m["build_time_s"] if tool == "kerchunk_virtual" else None,
                                  "query_time_s": m["query_time_s"] if tool == "kerchunk_virtual" else None}
                    if tool == "hydroinquire":
                        e = q[0]["_raw"]["estimate"]
                        row.update(card_bytes=e.get("bytes_compressed"), card_seconds=e.get("seconds"),
                                   gate=(e.get("gate") or {}).get("verdict", "ok" if e.get("gate_ok") else
                                         ("offer" if e.get("gate_confirmable") else "refused")))
                    rows.append(row)
                elif est_f.exists():
                    e = json.loads(est_f.read_text(encoding="utf-8"))
                    x = e["expected"]
                    row = base | {"status": e["status"], "n": 0, "units": e["inputs"].get("units"),
                                  "time_s": x.get("exp_seconds"), "client_bytes": x.get("exp_client_bytes"),
                                  "wire_bytes": x.get("exp_wire_bytes"), "reason": e.get("reason"),
                                  "build_time_s": x.get("exp_build_seconds"), "query_time_s": x.get("exp_query_seconds")}
                    c = e["inputs"].get("card")
                    if c:
                        row.update(card_bytes=c.get("bytes_compressed"), card_seconds=c.get("seconds"),
                                   gate=(c.get("gate") or {}).get("verdict"))
                    elif e["inputs"].get("gate"):
                        row["gate"] = e["inputs"]["gate"].get("verdict")
                    rows.append(row)
                else:
                    rows.append(base | {"status": "missing", "n": 0})
    return rows


def decisions():
    f = RAW / "decisions.jsonl"
    return [json.loads(x) for x in f.read_text(encoding="utf-8").splitlines() if x.strip()] if f.exists() else []


def equivalence(spec):
    lines, fails, pairs = [], [], 0
    for arch in sl.ARCHES:
        for w in sl.WINDOWS:
            cid = sl.cell_id(arch, w)
            all_q = {t: [r for r in rs._load(f"{t}-{cid}-r[0-9]*.json") if r["ok"] and r["phase"] == "query"]
                     for t in spec[cid]["tools"]}
            irq = all_q.get("hydroinquire", [])
            if not irq:
                if any(all_q[t] for t in all_q if t != "hydroinquire"):
                    fails.append(f"{cid}: baseline measured but no HydroInquire answer to compare with")
                continue
            ref = irq[0]["answer"]
            for r in irq[1:]:
                ok, err, why = summarize.compare_answers(ref, r["answer"])
                lines.append(f"- {cid} hydroinquire r{r['round']} vs r{irq[0]['round']}: {'OK' if ok else 'MISMATCH'} {err} {why}")
                if not ok:
                    fails.append(f"{cid} hydroinquire r{r['round']} differs from its own r{irq[0]['round']} ({why or err})")
            for t, rs_ in all_q.items():
                if t == "hydroinquire":
                    continue
                for r in rs_:
                    pairs += 1
                    ok, err, why = summarize.compare_answers(ref, r["answer"])
                    lines.append(f"- {cid} {t} r{r['round']}: {'OK' if ok else 'MISMATCH'}  max rel err {err} {why}  "
                                 f"(hydroinquire {ref.get('value')} vs {r['answer'].get('value')} {ref.get('units')})")
                    if not ok:
                        fails.append(f"{cid} {t} r{r['round']} mismatch ({why or err})")
    return lines, fails, pairs


def one_year_check(spec):
    """Check 4: for each measured 1-year cell, what a fit through its measured 1d..3m windows predicted."""
    out = []
    for arch in sl.ARCHES:
        cid = sl.cell_id(arch, "1y")
        for tool in spec[cid]["tools"]:
            m = rs.measured_window(tool, cid, spec[cid], arch)
            if not m:
                continue
            past = []
            for w in ("1d", "1w", "1m", "3m"):
                p = rs.measured_window(tool, sl.cell_id(arch, w), spec[sl.cell_id(arch, w)], arch)
                if p:
                    past.append(p | {"window": w})
            if not past:
                continue
            days = spec[cid]["scaling"]["days"]
            pts = [(p["days"], p["time_s"]) for p in past]
            t_pred = sl.predict_time(pts, days)
            big = max(past, key=lambda p: p["days"])
            b_pred = m["units"] * big["client"] / big["units"]
            rec = {"arch": arch, "tool": tool, "windows": [p["window"] for p in past], "t_pred": t_pred, "t_meas": m["time_s"],
                   "b_pred": b_pred, "b_meas": m["client"], "wire_meas": m["wire"], "units": m["units"],
                   "rate_window": big["window"]}
            if tool == "hydroinquire":
                q = rs._load(f"hydroinquire-{cid}-r[0-9]*.json")
                rec["card_bytes"] = next((r["_raw"]["estimate"]["bytes_compressed"] for r in q if r["ok"]), None)
            out.append(rec)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out-dir")
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--max-gb", type=float, default=2.0)
    ap.add_argument("--max-min", type=float, default=15.0)
    a = ap.parse_args()
    spec = sl.load_spec()
    rows = build_rows(spec)
    decs = decisions()

    # ---- scaling.csv ---------------------------------------------------------
    cols = ["archive", "window", "days", "id", "tool", "status", "n", "units", "time_s", "time_min_s", "time_max_s",
            "client_bytes", "wire_bytes", "build_time_s", "query_time_s", "card_bytes", "card_seconds", "gate", "reason"]
    with open(OUT / "scaling.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=cols, extrasaction="ignore")
        w.writeheader()
        w.writerows(rows)

    # ---- table-scaling.md ----------------------------------------------------
    md = ["# Table 4.2b - speed and bytes against window length", "",
          f"Cap per run: {a.max_gb:g} GB or {a.max_min:g} min. Windows of a month or less: median (min-max) of 3 cold "
          "runs; 3 months and 1 year: 1 run. **Wire bytes** (headline) are the minimum over the runs of the "
          "non-loopback NIC delta; **own bytes** are the tool's own count (HydroInquire: compressed chunk/message bytes "
          "its reader reports; baselines: HTTP body bytes at the client). Time runs from the start of the work to "
          "the answer, imports included. Kerchunk time and bytes are build plus query. Rows marked "
          "*extrapolated* were not run: bytes are chunk or message arithmetic (units x measured bytes per unit), "
          "time is the least-squares line through the same tool's measured windows (see decisions.md for the "
          "inputs). *refused* means HydroInquire declined the window.", ""]
    for arch in sl.ARCHES:
        md += [f"## {sl.ARCH_TITLE[arch]}", "",
               "| Window | Tool | Status | n | Wire bytes (MB) | Own bytes (MB) | Time (s) | Units | Gate / note |",
               "|---|---|---|---|---|---|---|---|---|"]
        for w in sl.WINDOWS:
            for r in [x for x in rows if x["archive"] == arch and x["window"] == w]:
                st = r["status"]
                if st == "measured":
                    lo, hi = r.get("time_min_s"), r.get("time_max_s")
                    t = secs(r["time_s"], 2) if (lo is None or r["n"] == 1) else f"{r['time_s']:.2f} ({lo:.2f}-{hi:.2f})"
                    note = (f"gate {r.get('gate')}, card {mb(r.get('card_bytes'))} MB / {secs(r.get('card_seconds'))} s"
                            if r["tool"] == "hydroinquire" else "")
                    if r["tool"] == "kerchunk_virtual":
                        note = f"build {secs(r['build_time_s'])} s + query {secs(r['query_time_s'])} s"
                    md.append(f"| {sl.WINDOW_LABEL[w]} | {TITLES[r['tool']]} | measured | {r['n']} | {mb(r['wire_bytes'])} | "
                              f"{mb(r['client_bytes'])} | {t} | {r['units']} | {note} |")
                else:
                    note = r.get("reason") or ""
                    if r.get("gate"):
                        note = f"gate {r['gate']}; " + note
                    md.append(f"| {sl.WINDOW_LABEL[w]} | {TITLES[r['tool']]} | *{st if st != 'extrapolate' else 'extrapolated'}* | 0 | "
                              f"{('~' + mb(r.get('wire_bytes'))) if r.get('wire_bytes') else 'n/a'} | "
                              f"{('~' + mb(r.get('client_bytes'))) if r.get('client_bytes') else 'n/a'} | "
                              f"{('~' + secs(r.get('time_s'))) if r.get('time_s') else 'n/a'} | {r.get('units') or ''} | {note} |")
        md.append("")

    chk = one_year_check(spec)
    md += ["## Extrapolation error at one year (measured 1-year cells)", "",
           "What a fit through the same tool's measured windows from 1 day to 3 months would have predicted for the "
           "1-year cell (time: least-squares line in days; bytes: units x own bytes per unit of the largest window used), "
           "against what was measured.", "",
           "| Archive | Tool | Windows used | Time predicted (s) | Time measured (s) | Time error | Own bytes predicted (MB) | "
           "Own bytes measured (MB) | Bytes error |", "|---|---|---|---|---|---|---|---|---|"]
    for c in chk:
        te = (c["t_pred"] - c["t_meas"]) / c["t_meas"] * 100
        be = (c["b_pred"] - c["b_meas"]) / c["b_meas"] * 100
        md.append(f"| {c['arch']} | {TITLES[c['tool']]} | {', '.join(c['windows'])} | {c['t_pred']:.1f} | {c['t_meas']:.1f} | "
                  f"{te:+.0f}% | {mb(c['b_pred'])} | {mb(c['b_meas'])} | {be:+.0f}% |")
    if not chk:
        md.append("| (no 1-year cell was measured) | | | | | | | | |")
    (OUT / "table-scaling.md").write_text("\n".join(md) + "\n", encoding="utf-8")

    # ---- decisions.md --------------------------------------------------------
    dm = ["# Run-or-extrapolate decisions", "",
          f"Cap: {a.max_gb:g} GB or {a.max_min:g} min per run. Expected bytes: HydroInquire = its cost card; baselines = units x "
          "measured bytes per unit. Expected time = least-squares line (proportional with one measured window); n/a = "
          "first window, nothing shorter to extrapolate from.", "",
          "| Cell | Tool | Decision | Units | Expected bytes (MB) | Expected time (s) | Gate | Reason |", "|---|---|---|---|---|---|---|---|"]
    for d in decs:
        g = (d.get("gate") or {}).get("verdict", "")
        dm.append(f"| {d['id']} | {TITLES[d['tool']]} | {d['decision']} | {d.get('units')} | {mb(d.get('exp_client_bytes'))} | "
                  f"{secs(d.get('exp_seconds'))} | {g} | {d.get('reason')} |")
    (OUT / "decisions.md").write_text("\n".join(dm) + "\n", encoding="utf-8")

    eq_lines, eq_fail, pairs = equivalence(spec)
    (OUT / "equivalence-scaling.md").write_text(
        "# Equivalence report (scaling)\n\nReference: HydroInquire's answer. Tolerance: relative 1e-5.\n\n" + "\n".join(eq_lines) + "\n",
        encoding="utf-8")
    print(f"wrote {OUT / 'scaling.csv'}, {OUT / 'table-scaling.md'}, {OUT / 'decisions.md'}, {OUT / 'equivalence-scaling.md'}")

    if not a.check:
        return
    bad = False
    cap_b, cap_s = a.max_gb * 1e9, a.max_min * 60

    # ---- check 1 ------------------------------------------------------------
    c1 = []
    n_run = n_skip = n_noexp = 0
    expected_pairs = {(sl.cell_id(ar, w), t) for ar in sl.ARCHES for w in sl.WINDOWS for t in spec[sl.cell_id(ar, w)]["tools"]}
    seen = {}
    for d in decs:
        seen[(d["id"], d["tool"])] = d
    for key in sorted(expected_pairs - set(seen)):
        c1.append(f"{key[0]} {key[1]}: no decision logged")
    for key, d in seen.items():
        if d["decision"] == "run":
            n_run += 1
            if d.get("exp_client_bytes") is None and d.get("exp_seconds") is None:
                n_noexp += 1
            if (d.get("exp_client_bytes") or 0) > cap_b:
                c1.append(f"{key}: ran with expected bytes {d['exp_client_bytes']/1e9:.2f} GB over the cap")
            if (d.get("exp_seconds") or 0) > cap_s:
                c1.append(f"{key}: ran with expected time {d['exp_seconds']/60:.1f} min over the cap")
        else:
            n_skip += 1
            ef = RAW / f"estimate-{d['tool']}-{d['id']}.json"
            if not ef.exists():
                c1.append(f"{key}: skipped without an estimate record")
                continue
            e = json.loads(ef.read_text(encoding="utf-8"))
            if d["decision"] == "extrapolate" and not (e["method"].get("bytes") and e["method"].get("time") and e["inputs"].get("basis")):
                c1.append(f"{key}: estimate record lacks its method or inputs")
    # what actually happened must also be under the cap
    for r in rows:
        if r["status"] == "measured":
            if (r["client_bytes"] or 0) > cap_b:
                c1.append(f"{r['id']} {r['tool']}: measured own bytes {r['client_bytes']/1e9:.2f} GB over the cap")
            if (r["time_s"] or 0) > cap_s:
                c1.append(f"{r['id']} {r['tool']}: measured time {r['time_s']/60:.1f} min over the cap")
    print(f"[1] cap: {'FAIL' if c1 else 'PASS'}  ({n_run} cells run, {n_skip} not run with estimate records, "
          f"{n_noexp} run decisions had no expectation because they are the first window)")
    for x in c1:
        print("   - " + x)
    bad |= bool(c1)

    # ---- check 2 ------------------------------------------------------------
    if eq_fail or pairs == 0:
        bad = True
        print(f"[2] equivalence: FAIL ({pairs} baseline runs compared)")
        for x in eq_fail:
            print("   - " + x)
    else:
        print(f"[2] equivalence: PASS  all {pairs} measured baseline runs within 1e-5 of HydroInquire")

    # ---- check 3 ------------------------------------------------------------
    c3 = []
    nmeas = 0
    for r in rows:
        if r["status"] != "measured":
            continue
        nmeas += 1
        want = 3 if r["days"] <= 31 else 1
        if r["n"] != want:
            c3.append(f"{r['id']} {r['tool']}: n={r['n']} (expected {want})")
    for d in decs:
        if d["decision"] == "run":
            m = [r for r in rows if r["id"] == d["id"] and r["tool"] == d["tool"]][0]
            if m["status"] != "measured":
                c3.append(f"{d['id']} {d['tool']}: decided to run but no complete measured result")
    print(f"[3] run counts: {'FAIL' if c3 else 'PASS'}  ({nmeas} measured cells; n=3 for <= 1 month, n=1 for 3 months and 1 year)")
    for x in c3:
        print("   - " + x)
    bad |= bool(c3)

    # ---- check 4 (reported, checked by the reader) -----------------------------
    print("[4] extrapolation error for the measured 1-year cells (time: line through measured windows <= 3 months; "
          "bytes: units x own bytes per unit):")
    for c in chk:
        te = (c["t_pred"] - c["t_meas"]) / c["t_meas"] * 100
        be = (c["b_pred"] - c["b_meas"]) / c["b_meas"] * 100
        print(f"   {c['arch']:5s} {c['tool']:17s} windows {','.join(c['windows']):12s} time {c['t_pred']:8.1f}s pred vs {c['t_meas']:8.1f}s meas ({te:+.0f}%)"
              f"   bytes {c['b_pred']/1e6:9.1f} MB pred vs {c['b_meas']/1e6:9.1f} MB meas ({be:+.0f}%)")
    if not chk:
        print("   (no 1-year cell was measured)")
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
