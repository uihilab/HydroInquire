#!/usr/bin/env python3
"""Run each London Python script once with a fresh download directory."""
import argparse
from datetime import datetime, timezone
import importlib.metadata
import json
import random
from pathlib import Path
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[2]
IDS = tuple(f"q{i}" for i in range(1, 11))


def script_loc(path):
    return sum(bool(line.strip()) and not line.lstrip().startswith("#")
               for line in path.read_text().splitlines())


def completed_ids(path):
    if not path.exists():
        return set()
    return {record["id"] for line in path.read_text().splitlines() if line.strip()
            if (record := json.loads(line)).get("ok") is True}


def new_data_dir(root, qid):
    root.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    target = root / f"{qid}-{stamp}"
    target.mkdir()
    assert not any(target.iterdir()), f"cold directory is not empty: {target}"
    return target


BOX_LINE = "WEST, SOUTH, EAST, NORTH = -0.76, 51.212, 0.814, 51.812"


def nudged_copy(script, data_dir):
    """A copy whose north edge moves by 0.000001-0.000999 degrees (999 values, so reruns rarely repeat): the same 21 cells,
    but a request CDS has not seen. CDS serves a repeated request from its own
    store in seconds instead of queueing it, which is a warm
    cache on the server side; a brand-new user's question would not hit it."""
    source = script.read_text()
    assert source.count(BOX_LINE) == 1, f"box line not found once in {script}"
    nudge = random.randint(1, 999) / 1000000
    copy = data_dir.with_name(data_dir.name + ".py")
    copy.write_text(source.replace(BOX_LINE, BOX_LINE[:-6] + f"{51.812 + nudge:.6f}"))
    return copy, nudge


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--only", nargs="+", choices=IDS)
    args = parser.parse_args()
    out = ROOT / "results/london-python.jsonl"
    done = completed_ids(out)
    for qid in IDS:
        if args.only and qid not in args.only:
            continue
        if qid in done:
            print(qid, "already ok; skipped", flush=True)
            continue
        script = Path(__file__).with_name(f"{qid}.py")
        data_dir = new_data_dir(ROOT / "cache/python-cold", qid)
        started_at = datetime.now(timezone.utc).isoformat()
        start = time.monotonic()
        copy, nudge = nudged_copy(script, data_dir)
        run = subprocess.run([sys.executable, "-I", str(copy), "--data-dir", str(data_dir)],
                             capture_output=True, text=True)
        record = {"id": qid, "ok": run.returncode == 0,
                  "wall_s": time.monotonic() - start, "started_at": started_at,
                  "loc": script_loc(script), "north_nudge_deg": nudge, "python_version": sys.version.split()[0],
                  "cdsapi_version": importlib.metadata.version("cdsapi"),
                  "xarray_version": importlib.metadata.version("xarray")}
        try:
            if run.returncode:
                raise ValueError(f"subprocess exited {run.returncode}")
            lines = run.stdout.splitlines()
            if len(lines) != 1:
                raise ValueError(f"expected one stdout JSON line, got {len(lines)}")
            result = json.loads(lines[0])
            if result["id"] != qid or not result["files"]:
                raise ValueError("script result has wrong id or no files")
            record["output"] = result
            record["bytes_on_disk"] = sum(Path(file).stat().st_size for file in result["files"])
        except Exception as error:
            record["ok"] = False
            record["reason"] = str(error)
            record["stderr_tail"] = run.stderr[-4000:]
        with out.open("a") as stream:
            stream.write(json.dumps(record) + "\n")
        print(qid, "ok" if record["ok"] else "failed", flush=True)


if __name__ == "__main__":
    main()
