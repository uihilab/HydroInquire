"""run_all.py - Table 3: three rounds of every (query, tool) pair, each run in a fresh process with empty caches.

    python run_all.py                                               # all queries, 3 rounds
    python run_all.py --rounds 1 --queries q3,q6 --tools hydroinquire

Run it on an otherwise idle machine; the NIC cross-check counts everything the
machine receives.

Per round, every (query, tool) cell runs once. The tool order is rotated each
round (round 1: hydroinquire first, round 2: the next tool first, ...), so network drift
is spread across tools. Before EVERY run the cache directories (fsspec, herbie)
are emptied and the number of entries found is logged. A tool whose baseline
script does not exist is logged as "missing" and skipped.

kerchunk_virtual has two phases per cell, each in its own fresh process:
  1. --phase build   builds the reference files (timed, written to
                     raw/kerchunk_virtual-<id>-build-r<n>.json as phase "reference_build");
                     the refs directory for that query is wiped first.
  2. --phase query   opens the references and answers the question. The fsspec
                     cache is emptied before it; the references are not (they are
                     the one-off artifact the build row accounts for).

Outputs go to raw/ (BENCH_RAW_DIR): <tool>-<id>-r<n>.json, run-meta-<stamp>.json,
run-<stamp>.log.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import platform
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from harness import measure  # noqa: E402

TOOLS = ["hydroinquire", "xarray_zarr", "herbie_grib2", "kerchunk_virtual"]
BASELINES_DIR = Path(os.environ.get("BENCH_BASELINES_DIR", HERE / "baselines"))
TIMEOUT_S = 1800


def log(msg: str, fh=None):
    line = f"[{dt.datetime.now().strftime('%H:%M:%S')}] {msg}"
    print(line, flush=True)
    if fh:
        fh.write(line + "\n")
        fh.flush()


def network_description() -> dict:
    info = {"hostname": platform.node(), "os": platform.platform(), "nics_up": []}
    try:
        import psutil
        for name, st in psutil.net_if_stats().items():
            if st.isup and "loopback" not in name.lower():
                info["nics_up"].append({"name": name, "speed_mbps": st.speed})
    except Exception as e:  # noqa: BLE001
        info["nics_error"] = str(e)
    try:
        out = subprocess.run(["netsh", "wlan", "show", "interfaces"], capture_output=True,
                             text=True, timeout=10).stdout
        info["wlan"] = [l.strip() for l in out.splitlines()
                        if l.strip().startswith(("Name", "SSID", "State", "Radio type", "Receive rate"))]
    except Exception:  # noqa: BLE001
        pass
    return info


def cmd_for(tool: str, qid: str, out: Path, rnd: int, phase: str | None):
    if tool == "hydroinquire":
        node = shutil.which("node") or "node"
        return [node, str(HERE / "hydroinquire_run.mjs"), qid, "--round", str(rnd), "--out", str(out)]
    # Each baseline puts this scripts folder on sys.path itself, so
    # `from harness import measure` works however it is launched.
    c = [sys.executable, str(BASELINES_DIR / f"{tool}.py"), qid, "--out", str(out)]
    if phase:
        c += ["--phase", phase]
    return c


def run_cell(tool, qid, rnd, phase, fh, dry):
    suffix = "-build" if phase == "build" else ""
    out = measure.RAW_DIR / f"{tool}-{qid}{suffix}-r{rnd}.json"
    if out.exists():
        out.unlink()
    if phase != "build":
        before = measure.clear_caches()
    else:
        before = measure.clear_caches()
        for f in measure.refs_dir().glob(f"{qid}*"):
            f.unlink() if f.is_file() else shutil.rmtree(f, ignore_errors=True)
    after = measure.count_cache_entries()
    log(f"  {tool:<17} {qid} r{rnd}{' ['+phase+']' if phase else ''}: caches had {before} -> now {after}", fh)
    assert all(v == 0 for v in after.values()), "cache directories not empty"
    cmd = cmd_for(tool, qid, out, rnd, phase)
    if dry:
        log("    DRY: " + " ".join(cmd), fh)
        return None
    env = {"BENCH_ROUND": str(rnd), "BENCH_RAW_DIR": str(measure.RAW_DIR),
           "BENCH_WORK_DIR": str(measure.WORK_DIR), "PYTHONUTF8": "1"}
    try:
        res = measure.run_subprocess(cmd, env=env, cwd=str(HERE.parent.parent))
    except Exception as e:  # noqa: BLE001
        res = {"returncode": -1, "wall_ms": 0, "nic_recv_delta_bytes": 0,
               "polled_peak_tree_rss_bytes": 0, "stdout": "", "stderr": str(e)}
    rec = measure.last_json_line(res["stdout"]) if res["returncode"] == 0 else None
    if rec is None:
        rec = {"schema": measure.SCHEMA, "tool": tool, "id": qid, "round": rnd,
               "phase": "reference_build" if phase == "build" else "query", "ok": False,
               "error": (res["stderr"] or res["stdout"])[-1500:] or f"exit {res['returncode']}"}
    rec["outer"] = {k: res[k] for k in ("returncode", "wall_ms", "nic_recv_delta_bytes",
                                         "polled_peak_tree_rss_bytes")}
    rec["caches_entries_before_clear"] = before
    rec["caches_entries_at_start_checked"] = after
    out.write_text(json.dumps(rec), encoding="utf-8")
    log(f"    -> {'ok' if rec.get('ok') else 'FAILED: ' + str(rec.get('error'))[:200]}  "
        f"process wall {res['wall_ms']/1000:.1f}s  nic {res['nic_recv_delta_bytes']/1e6:.1f} MB", fh)
    return rec


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--rounds", type=int, default=3)
    ap.add_argument("--queries", default="")
    ap.add_argument("--tools", default="")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()

    spec = json.loads((HERE / "queries.json").read_text(encoding="utf-8"))["queries"]
    want_q = [x for x in a.queries.split(",") if x]
    want_t = [x for x in a.tools.split(",") if x] or TOOLS
    spec = [q for q in spec if not want_q or q["id"] in want_q]

    measure.RAW_DIR.mkdir(parents=True, exist_ok=True)
    measure.WORK_DIR.mkdir(parents=True, exist_ok=True)
    stamp = dt.datetime.now().strftime("%Y%m%dT%H%M%S")
    fh = open(measure.RAW_DIR / f"run-{stamp}.log", "w", encoding="utf-8")
    meta = {"started": dt.datetime.now().isoformat(), "rounds": a.rounds,
            "network": network_description(), "tools_requested": want_t,
            "cpu_count": os.cpu_count(), "python": sys.version.split()[0]}
    (measure.RAW_DIR / f"run-meta-{stamp}.json").write_text(json.dumps(meta, indent=1), encoding="utf-8")
    log(f"run_all {stamp}: rounds={a.rounds} tools={want_t} queries={[q['id'] for q in spec]}", fh)

    missing = {t for t in want_t if t != "hydroinquire" and not (BASELINES_DIR / f"{t}.py").exists()}
    for t in sorted(missing):
        log(f"tool {t}: missing ({BASELINES_DIR / (t + '.py')} does not exist) - skipped", fh)

    for rnd in range(1, a.rounds + 1):
        k = (rnd - 1) % len(TOOLS)
        order = TOOLS[k:] + TOOLS[:k]
        order = [t for t in order if t in want_t and t not in missing]
        log(f"round {rnd}: tool order {order}", fh)
        for tool in order:
            for q in spec:
                if tool not in q["tools"]:
                    continue
                if tool == "kerchunk_virtual":
                    run_cell(tool, q["id"], rnd, "build", fh, a.dry_run)
                    run_cell(tool, q["id"], rnd, "query", fh, a.dry_run)
                else:
                    run_cell(tool, q["id"], rnd, None, fh, a.dry_run)
    meta["finished"] = dt.datetime.now().isoformat()
    meta["tools_missing"] = sorted(missing)
    (measure.RAW_DIR / f"run-meta-{stamp}.json").write_text(json.dumps(meta, indent=1), encoding="utf-8")
    log("done", fh)
    fh.close()


if __name__ == "__main__":
    main()
