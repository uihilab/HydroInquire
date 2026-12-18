"""run_scaling.py - Figure 8: bytes and time against window length, under a size and time cap.

    python run_scaling.py --out-dir <folder> --idle-sample 60
    python run_scaling.py --out-dir <folder> --cells s-aorc-1d,s-era5-1d --rounds 1

<folder>/raw must hold resolved-s-*.json (node resolve.mjs --spec scaling.json). For every
(archive, window, tool) query, before running it:

  1. expected bytes : HydroInquire = its own cost card (hydroinquire_run.mjs --plan-only);
                      a baseline = units (Zarr chunks / GRIB messages of the resolved selection) x the mean
                      bytes per unit measured in that tool's shorter windows of the same archive.
  2. expected time  : least-squares line through that tool's measured windows of the same archive.
  3. If expected bytes > --max-gb or expected time > --max-min the cell is NOT run; an `estimate` record
     (raw/estimate-<tool>-<id>.json) states the method and every input. Otherwise it runs.
  4. HydroInquire's budget gate is recorded. A verdict 'offer' (asks to confirm) is run when the cap allows it;
     a verdict 'refused' is reported as refused and not run.

Windows of 31 days or fewer: 3 cold runs (tool order rotated per round, caches emptied before each run, as
run_all.py); longer windows: 1 run. Every decision is appended to decisions.jsonl and the run log.
Runs go through run_all.run_cell (run, cache clearing, logging).
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import shutil
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent


def _early_env():
    """--out-dir must be applied before harness.measure is imported (it reads the env at import)."""
    if "--out-dir" in sys.argv:
        d = Path(sys.argv[sys.argv.index("--out-dir") + 1]).resolve()
        os.environ["BENCH_RAW_DIR"] = str(d / "raw")
        os.environ["BENCH_WORK_DIR"] = str(d / "work")
    if "BENCH_RAW_DIR" not in os.environ:
        sys.exit("refusing to run without --out-dir or BENCH_RAW_DIR (the default folder holds the Table 3 runs)")
    os.environ.setdefault("PYTHONUTF8", "1")


_early_env()
sys.path.insert(0, str(HERE))
import scaling_lib as sl  # noqa: E402
import summarize  # noqa: E402
from harness import measure  # noqa: E402
from run_all import log, network_description, run_cell  # noqa: E402

RAW = measure.RAW_DIR
RUN_FH = None
DEC_FILE = None


def say(msg):
    log(msg, RUN_FH)


def jwrite(path: Path, obj):
    path.write_text(json.dumps(obj, indent=1), encoding="utf-8")


# ---------------------------------------------------------------------------
# Reading what has been measured (always from disk, so a restart resumes)
# ---------------------------------------------------------------------------
def _load(pattern):
    out = []
    for f in sorted(RAW.glob(pattern)):
        try:
            r = json.loads(f.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            continue
        if r.get("schema") == measure.SCHEMA:
            out.append(summarize.norm(r) | {"_raw": r})
    return out


def measured_window(tool: str, cid: str, spec_cell: dict, arch: str):
    """Median time, bytes and units of the ok runs of one tool in one window, or None."""
    q = [r for r in _load(f"{tool}-{cid}-r[0-9]*.json") if r["ok"] and r["phase"] == "query"]
    if not q:
        return None
    resolved = sl.load_resolved(RAW, cid)
    if tool == "hydroinquire":
        units = sl.median([r["chunks_est"] for r in q])
    else:
        units, _ = sl.units_for(tool, arch, spec_cell, resolved)
    w = {"n": len(q), "units": units, "days": spec_cell["scaling"]["days"],
         "query_time_s": sl.median([r["wall_ms"] / 1e3 for r in q]),
         "query_client": sl.median([r["client_bytes"] for r in q]),
         "query_wire": min(r["nic_bytes"] for r in q if r["nic_bytes"] is not None),
         "time_s": None, "client": None, "wire": None, "build_time_s": 0.0, "build_client": 0.0}
    if tool == "kerchunk_virtual":
        b = {r["round"]: r for r in _load(f"{tool}-{cid}-build-r[0-9]*.json") if r["ok"]}
        pairs = [(b[r["round"]], r) for r in q if r["round"] in b]
        if not pairs:
            return None
        w["build_time_s"] = sl.median([bb["wall_ms"] / 1e3 for bb, _ in pairs])
        w["build_client"] = sl.median([bb["client_bytes"] for bb, _ in pairs])
        w["time_s"] = sl.median([(bb["wall_ms"] + qq["wall_ms"]) / 1e3 for bb, qq in pairs])
        w["client"] = sl.median([bb["client_bytes"] + qq["client_bytes"] for bb, qq in pairs])
        w["wire"] = min(bb["nic_bytes"] + qq["nic_bytes"] for bb, qq in pairs)
        w["n"] = len(pairs)
    else:
        w["time_s"], w["client"], w["wire"] = w["query_time_s"], w["query_client"], w["query_wire"]
    return w


# ---------------------------------------------------------------------------
# Decisions
# ---------------------------------------------------------------------------
def hydroinquire_plan(cid: str, args) -> dict:
    """hydroinquire_run.mjs --plan-only: the cost card and the budget-gate verdict, no chunk read."""
    cmd = [shutil.which("node") or "node", str(HERE / "hydroinquire_run.mjs"), cid, "--plan-only"]
    env = {"BENCH_RAW_DIR": str(RAW), "BENCH_WORK_DIR": str(measure.WORK_DIR), "PYTHONUTF8": "1"}
    res = measure.run_subprocess(cmd, env=env, cwd=str(HERE.parent.parent))
    rec = measure.last_json_line(res["stdout"]) if res["returncode"] == 0 else None
    if rec is None:
        return {"ok": False, "error": (res["stderr"] or res["stdout"])[-800:], "plan_wall_s": res["wall_ms"] / 1e3,
                "plan_nic_bytes": res["nic_recv_delta_bytes"]}
    rec["plan_wall_s"] = res["wall_ms"] / 1e3
    rec["plan_nic_bytes"] = res["nic_recv_delta_bytes"]
    return rec


def decide(tool: str, arch: str, window: str, spec: dict, args, plan: dict | None) -> dict:
    cid = sl.cell_id(arch, window)
    cell = spec[cid]
    days = cell["scaling"]["days"]
    cap_b, cap_s = args.max_gb * 1e9, args.max_min * 60.0
    d = {"tool": tool, "id": cid, "archive": arch, "window": window, "days": days,
         "cap": {"max_gb": args.max_gb, "max_min": args.max_min}}
    resolved = sl.load_resolved(RAW, cid)
    refused = sl.load_refused(RAW, cid)

    past = []   # measured shorter windows of this tool and archive
    for w2 in sl.WINDOWS:
        if spec[sl.cell_id(arch, w2)]["scaling"]["days"] >= days:
            continue
        m = measured_window(tool, sl.cell_id(arch, w2), spec[sl.cell_id(arch, w2)], arch)
        if m:
            past.append(m | {"window": w2})
    d["basis"] = [{"window": p["window"], "days": p["days"], "units": p["units"], "n": p["n"],
                   "time_s": p["time_s"], "build_time_s": p["build_time_s"], "client_bytes": p["client"],
                   "wire_bytes": p["wire"]} for p in past]

    # ---- HydroInquire: its own cost card and the gate ----------------------------
    if tool == "hydroinquire":
        if refused:
            d.update(decision="refused", reason="planner refused the window before any estimate: "
                     + "; ".join(refused["errors"]), card=None)
            d["units"] = days * sl.MSG_PER_DAY[arch] if arch in sl.MSG_PER_DAY else None
            d["units_how"] = "GRIB messages = days x cycles per day (planner refused: no cost card)"
        else:
            card = (plan or {}).get("estimate")
            if not plan or not plan.get("ok") or not card:
                d.update(decision="error", reason=f"plan-only call failed: {(plan or {}).get('error')}")
                return d
            d["card"] = card
            d["units"], d["units_how"] = card["chunks"], "HydroInquire cost card chunk count"
            d["exp_client_bytes"] = card["bytes_compressed"]
            d["bytes_method"] = "HydroInquire cost card (estimate.bytes_compressed)"
            d["gate"] = card["gate"]
    else:
        units, how = sl.units_for(tool, arch, cell, resolved)
        d["units"], d["units_how"] = units, how

    # ---- bytes -------------------------------------------------------------
    if past and d.get("units") is not None:
        big = max(past, key=lambda p: p["days"])
        d["rate_basis_window"] = big["window"]
        d["rate_client_bytes_per_unit"] = big["client"] / big["units"]
        d["wire_over_client"] = (big["wire"] / big["client"]) if big["client"] else None
        arithmetic = d["units"] * d["rate_client_bytes_per_unit"]
        d["arithmetic_client_bytes"] = arithmetic
        if tool == "hydroinquire" and "exp_client_bytes" not in d:
            d["exp_client_bytes"] = arithmetic
            d["bytes_method"] = (f"no cost card; units ({d['units']}) x mean client bytes per unit measured in the "
                                 f"{big['window']} window ({d['rate_client_bytes_per_unit']:.0f} B/unit)")
        if tool != "hydroinquire":
            d["exp_client_bytes"] = arithmetic
            d["bytes_method"] = (f"units ({d['units']}) x mean client bytes per unit measured in the "
                                 f"{big['window']} window ({d['rate_client_bytes_per_unit']:.0f} B/unit)")
        if d.get("wire_over_client"):
            d["exp_wire_bytes"] = (d["exp_client_bytes"] if tool != "hydroinquire" else arithmetic) * d["wire_over_client"]
    # ---- time --------------------------------------------------------------
    pts = [(p["days"], p["time_s"]) for p in past]
    d["time_points"] = pts
    if pts:
        fit = sl.fit_line(pts)
        d["time_fit"] = {"a_s": fit[0], "b_s_per_day": fit[1], "n_points": fit[2]}
        d["exp_seconds"] = sl.predict_time(pts, days)
        d["time_method"] = ("least-squares line through " + ", ".join(f"{p['window']} ({p['time_s']:.1f} s)" for p in past)
                            if len(pts) > 1 else f"proportional to the single measured window "
                            f"({past[0]['window']}, {past[0]['time_s']:.1f} s for {past[0]['days']} d)")
        if tool == "kerchunk_virtual":     # also the two phases on their own
            d["exp_build_seconds"] = sl.predict_time([(p["days"], p["build_time_s"]) for p in past], days)
            d["exp_query_seconds"] = sl.predict_time([(p["days"], p["time_s"] - p["build_time_s"]) for p in past], days)

    # ---- the rule ------------------------------------------------------------
    if "decision" in d:           # refused / error already set
        return d
    if tool == "hydroinquire" and d["gate"]["verdict"] == "refused":
        d.update(decision="refused", reason="budget gate refused: " + str(d["gate"]["reason"]))
        return d
    exceeded = []
    if d.get("exp_client_bytes") is not None and d["exp_client_bytes"] > cap_b:
        exceeded.append(f"bytes {d['exp_client_bytes']/1e9:.2f} GB > {args.max_gb} GB")
    if d.get("exp_seconds") is not None and d["exp_seconds"] > cap_s:
        exceeded.append(f"time {d['exp_seconds']/60:.1f} min > {args.max_min} min")
    d["cap_exceeded"] = exceeded
    if exceeded:
        d.update(decision="extrapolate", reason="; ".join(exceeded))
    elif not past and days > 1:
        d.update(decision="no_basis", reason="no measured shorter window to estimate from; not run")
    else:
        why = "within the cap"
        if not past:
            why += " (1-day cell: the first window, no shorter window to extrapolate from)"
        if tool == "hydroinquire" and d["gate"]["verdict"] == "offer":
            why += f"; the gate only OFFERED it ({d['gate']['reason']}) - run because the cap allows it"
        d.update(decision="run", reason=why)
    return d


def fmt_decision(d: dict) -> str:
    eb = d.get("exp_client_bytes")
    es = d.get("exp_seconds")
    extra = ""
    if d["tool"] == "hydroinquire":
        g = d.get("gate") or {}
        extra = f" gate={g.get('verdict')} card_seconds={g.get('seconds')}"
    return (f"DECISION {d['id']} {d['tool']}: {d['decision'].upper()}  units={d.get('units')}  "
            f"expected bytes={'n/a' if eb is None else f'{eb/1e6:.1f} MB'}  "
            f"expected time={'n/a' if es is None else f'{es:.1f} s ({es/60:.1f} min)'}  "
            f"cap {d['cap']['max_gb']} GB / {d['cap']['max_min']} min{extra}  | {d.get('reason')}")


def write_estimate(d: dict):
    """The estimate record of a cell that is not run."""
    est = {"schema": "bench-compare/estimate/1", "tool": d["tool"], "id": d["id"], "archive": d["archive"],
           "window": d["window"], "days": d["days"], "status": {"extrapolate": "extrapolated", "refused": "refused",
                                                              "no_basis": "no_basis", "error": "error"}[d["decision"]],
           "reason": d.get("reason"), "method": {"bytes": d.get("bytes_method"), "time": d.get("time_method")},
           "inputs": {k: d.get(k) for k in ("units", "units_how", "basis", "rate_basis_window",
                                            "rate_client_bytes_per_unit", "wire_over_client", "time_points",
                                            "time_fit", "card", "gate", "arithmetic_client_bytes")},
           "expected": {k: d.get(k) for k in ("exp_client_bytes", "exp_wire_bytes", "exp_seconds",
                                              "exp_build_seconds", "exp_query_seconds")},
           "cap": d["cap"], "cap_exceeded": d.get("cap_exceeded")}
    jwrite(RAW / f"estimate-{d['tool']}-{d['id']}.json", est)


# ---------------------------------------------------------------------------
# Idle traffic
# ---------------------------------------------------------------------------
def idle_sample(seconds: int):
    import psutil
    say(f"idle NIC sample for {seconds} s (no other job from this harness is running)")
    def snap():
        return {n: c.bytes_recv for n, c in psutil.net_io_counters(pernic=True).items()
                if "loopback" not in n.lower() and n.lower() not in ("lo", "lo0")}
    a, t0 = snap(), time.time()
    series = []
    while time.time() - t0 < seconds:
        time.sleep(5)
        series.append(sum(snap().values()) - sum(a.values()))
    b, t1 = snap(), time.time()
    per = {n: b.get(n, 0) - a.get(n, 0) for n in b}
    rec = {"started": dt.datetime.fromtimestamp(t0).isoformat(), "seconds": t1 - t0,
           "recv_bytes_total": sum(per.values()), "recv_bytes_per_nic": per,
           "mean_bytes_per_s": sum(per.values()) / (t1 - t0), "cumulative_every_5s": series}
    jwrite(RAW / "idle-traffic.json", rec)
    say(f"idle traffic: {rec['recv_bytes_total']/1e3:.1f} kB in {rec['seconds']:.0f} s "
        f"({rec['mean_bytes_per_s']/1e3:.2f} kB/s); per NIC {per}")


# ---------------------------------------------------------------------------
def main():
    global RUN_FH, DEC_FILE
    ap = argparse.ArgumentParser()
    ap.add_argument("--out-dir", help="folder holding raw\\ and work\\ (also read from BENCH_RAW_DIR)")
    ap.add_argument("--max-gb", type=float, default=2.0)
    ap.add_argument("--max-min", type=float, default=15.0)
    ap.add_argument("--cells", default="", help="comma list of ids (default: all 20)")
    ap.add_argument("--archives", default="")
    ap.add_argument("--tools", default="")
    ap.add_argument("--rounds", type=int, default=3, help="runs for windows of 31 days or fewer (longer: 1)")
    ap.add_argument("--idle-sample", type=int, default=0, help="seconds of idle NIC sampling before the run")
    ap.add_argument("--resolved-from", default="", help="copy resolved-/refused- files for the chosen cells from here")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()

    spec = sl.load_spec()
    want_c = {x for x in a.cells.split(",") if x}
    want_a = [x for x in a.archives.split(",") if x] or sl.ARCHES
    want_t = [x for x in a.tools.split(",") if x] or sl.TOOLS
    RAW.mkdir(parents=True, exist_ok=True)
    measure.WORK_DIR.mkdir(parents=True, exist_ok=True)
    if a.resolved_from:
        for f in Path(a.resolved_from).glob("*-s-*.json"):
            cid = f.stem.split("-", 1)[1]
            if not want_c or cid in want_c:
                shutil.copy2(f, RAW / f.name)

    stamp = dt.datetime.now().strftime("%Y%m%dT%H%M%S")
    RUN_FH = open(RAW / f"run-scaling-{stamp}.log", "a", encoding="utf-8")
    DEC_FILE = RAW / "decisions.jsonl"
    t_start = time.time()
    jwrite(RAW / f"run-meta-scaling-{stamp}.json", {
        "started": dt.datetime.now().isoformat(), "args": vars(a), "network": network_description(),
        "cpu_count": os.cpu_count(), "python": sys.version.split()[0]})
    say(f"run_scaling {stamp}: cap {a.max_gb} GB / {a.max_min} min, rounds {a.rounds}, tools {want_t}")
    if a.idle_sample and not a.dry_run:
        idle_sample(a.idle_sample)

    for arch in want_a:
        for window in sl.WINDOWS:
            cid = sl.cell_id(arch, window)
            if want_c and cid not in want_c:
                continue
            cell = spec[cid]
            days = cell["scaling"]["days"]
            tools = [t for t in sl.TOOLS if t in cell["tools"] and t in want_t]
            n = sl.runs_for(days, a.rounds)
            say(f"=== {cid}: {cell['question']} ({days} d, {n} run(s) per tool) ===")
            to_run = []
            for tool in tools:
                est_f = RAW / f"estimate-{tool}-{cid}.json"
                done = measured_window(tool, cid, cell, arch)
                if done and done["n"] >= n:
                    say(f"RESUME {cid} {tool}: {done['n']} ok run(s) already on disk, not repeated")
                    continue
                if est_f.exists():
                    say(f"RESUME {cid} {tool}: estimate record already on disk, not repeated")
                    continue
                plan = None
                if tool == "hydroinquire" and not sl.load_refused(RAW, cid) and not a.dry_run:
                    plan = hydroinquire_plan(cid, a)
                    say(f"  plan-only {cid}: {json.dumps(plan.get('estimate') or plan.get('error'))[:600]}")
                if a.dry_run:
                    say(f"  DRY {cid} {tool}: would plan and decide here")
                    continue
                d = decide(tool, arch, window, spec, a, plan)
                say(fmt_decision(d))
                with open(DEC_FILE, "a", encoding="utf-8") as fh:
                    fh.write(json.dumps(d) + "\n")
                if d["decision"] == "run":
                    to_run.append(tool)
                else:
                    write_estimate(d)
            if a.dry_run:
                continue
            for rnd in range(1, n + 1):
                k = (rnd - 1) % max(1, len(to_run))
                order = to_run[k:] + to_run[:k]
                for tool in order:
                    try:
                        if tool == "kerchunk_virtual":
                            b = run_cell(tool, cid, rnd, "build", RUN_FH, False)
                            if b and b.get("ok"):
                                run_cell(tool, cid, rnd, "query", RUN_FH, False)
                        else:
                            run_cell(tool, cid, rnd, None, RUN_FH, False)
                    except Exception as e:  # noqa: BLE001
                        say(f"  EXCEPTION {tool} {cid} r{rnd}: {type(e).__name__}: {e}")
            for tool in to_run:
                m = measured_window(tool, cid, cell, arch)
                say(f"  MEASURED {cid} {tool}: " + ("no ok run" if not m else
                    f"n={m['n']} time={m['time_s']:.1f} s client bytes={m['client']/1e6:.1f} MB wire={m['wire']/1e6:.1f} MB"))
    say(f"done; total wall {(time.time()-t_start)/60:.1f} min")
    RUN_FH.close()


if __name__ == "__main__":
    main()
