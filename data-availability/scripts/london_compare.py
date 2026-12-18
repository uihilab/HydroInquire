#!/usr/bin/env python3
"""Join completed London reference and HydroInquire runs without fetching data."""
import argparse
import json
from pathlib import Path
import statistics


def _metrics(reference, measured):
    keys = sorted(set(reference) & set(measured))
    if not keys:
        raise ValueError("no matching series keys")
    errors = {key: measured[key] - reference[key] for key in keys}
    vals = list(errors.values())
    return {"bias": statistics.fmean(vals), "mae": statistics.fmean(map(abs, vals)),
            "max_abs_error": max(map(abs, vals)), "errors": errors,
            "matched_keys": len(keys), "missing_keys": sorted(set(reference) - set(measured))}


def _smooth(threshold):
    keys = sorted(threshold, key=int)
    return {key: statistics.fmean(threshold[keys[(i + j) % len(keys)]]
                                  for j in range(-15, 16)) for i, key in enumerate(keys)}


def _slope(series):
    years = [int(y) for y in sorted(series)]
    values = [series[str(y)] for y in years]
    mx, my = statistics.fmean(years), statistics.fmean(values)
    return sum((x - mx) * (y - my) for x, y in zip(years, values)) / sum((x - mx) ** 2 for x in years)


def compare(reference, runs, python_runs=()):
    rows = []
    python_by_id = {}
    for record in python_runs:
        if record.get("ok") or record["id"] not in python_by_id:
            python_by_id[record["id"]] = record
    latest = {(run["id"], run["rung"]): run for run in runs}
    for run in latest.values():
        qid, rung = run["id"], run["rung"]
        python = python_by_id.get(qid)
        row = {"id": qid, "rung": rung, "status": run.get("status", "unknown"),
               "chosen": run.get("chosen"), "planner_correct": run.get("plan", {}).get("verdict", {}).get("final", {}).get("all"),
               "reason": run.get("reason"),
               "python_status": "ok" if python and python.get("ok") else "failed" if python else "missing"}
        if row["status"] != "ok":
            rows.append(row); continue
        ref = reference.get(qid, {})
        if ref.get("status") != "ok":
            row.update(status="pending-reference", reason=ref.get("reason", "reference missing"))
            rows.append(row); continue
        r = run["response"]
        if qid == "q3" and (r.get("units") != "mm" or ref.get("units") != "mm"):
            row.update(status="unit-mismatch", reason=f"q3 requires mm; HydroInquire {r.get('units')} vs reference {ref.get('units')}")
            rows.append(row); continue
        if r.get("units") != ref.get("units"):
            row.update(status="unit-mismatch", reason=f"HydroInquire {r.get('units')} vs reference {ref.get('units')}")
            rows.append(row); continue
        answer = ref["answer"]
        if qid in ("q7", "q8", "q9", "q10"):
            if qid == "q7":
                values = r.get("values") or []
                if len(values) != 1 or values[0] is None:
                    row.update(status="incomplete", reason="scalar answer missing")
                else:
                    row.update(reference=answer, measured=values[0],
                               max_abs_error=abs(values[0] - answer))
                script_answer = (python.get("output") or {}).get("answer") if python and python.get("ok") else None
                if script_answer is not None:
                    row["script_max_abs_error"] = abs(script_answer - answer)
            else:
                expected = {str(k): v for k, v in answer.items()}
                if qid == "q9":
                    clim = r.get("climatology") or {}
                    measured = {str(k): v for k, v in zip(clim.get("keys", []), clim.get("values", []))
                                if v is not None}
                else:
                    measured = {str(item["label"]): item["value"] for item in r.get("series", [])
                                if item.get("value") is not None and not item.get("failed")}
                try:
                    row.update(_metrics(expected, measured))
                    if row["missing_keys"]:
                        row.update(status="incomplete", reason="missing series periods")
                except ValueError as error:
                    row.update(status="incomplete", reason=str(error))
                if python and python.get("ok"):
                    script = {str(k): v for k, v in (python.get("output") or {}).get("series", {}).items()}
                    try:
                        script_metrics = _metrics(expected, script)
                        row["script_max_abs_error"] = script_metrics["max_abs_error"]
                        row["script_errors"] = script_metrics["errors"]
                        row["script_missing_keys"] = script_metrics["missing_keys"]
                    except ValueError:
                        pass
        elif qid in ("q1", "q2", "q6"):
            values = r.get("values") or []
            if len(values) != 1 or values[0] is None:
                row.update(status="incomplete", reason="scalar answer missing")
            else:
                row.update(reference=answer, measured=values[0], signed_error=values[0] - answer)
        elif qid in ("q3", "q4"):
            expected = answer if qid == "q3" else answer["series"]
            measured = {item["label"]: item["value"] for item in r.get("series", [])
                        if item.get("value") is not None and not item.get("failed")}
            try:
                row.update(_metrics(expected, measured))
                if row["missing_keys"]:
                    row.update(status="incomplete", reason="missing series periods")
                if qid == "q4" and len(measured) >= 2:
                    row["slope_diff_per_decade"] = 10 * (_slope(measured) - answer["slope_per_year"])
            except ValueError as error:
                row.update(status="incomplete", reason=str(error))
        else:
            clim = r.get("climatology") or {}
            measured = {str(k): v for k, v in zip(clim.get("keys", []), clim.get("values", [])) if v is not None}
            expected = {str(k): v for k, v in answer["threshold"].items()}
            try:
                row.update(_metrics(expected, measured))
                row["threshold_error"] = row.pop("errors")
                smooth = _metrics({str(k): v for k, v in answer["smooth31"].items()}, _smooth(measured))
                row["smooth31"] = smooth
                if row["missing_keys"]:
                    row.update(status="incomplete", reason="missing calendar days")
            except ValueError as error:
                row.update(status="incomplete", reason=str(error))
        measured_bytes = (r.get("stats") or {}).get("bytesCompressed")
        estimate = run.get("cost", {}).get("estimate") or {}
        estimated_bytes = (estimate.get("efficiency") or {}).get("bytesToFetch", estimate.get("bytesCompressed"))
        measured_chunks = (r.get("stats") or {}).get("chunksTouched")
        row["effort"] = {
            "hydroinquire_steps": 1, "hydroinquire_wall_s": ((run.get("plan", {}).get("planMs") or 0) +
                                                  (run.get("wallMs") or 0)) / 1000,
            "hydroinquire_bytes": measured_bytes if measured_bytes is not None else estimated_bytes,
            "hydroinquire_bytes_basis": "measured" if measured_bytes is not None else "estimated",
            "hydroinquire_chunks": measured_chunks if measured_chunks is not None else estimate.get("chunksTouched"),
            "hydroinquire_chunks_basis": "measured" if measured_chunks is not None else "estimated",
            "python_status": row["python_status"],
            "python_wall_s": python.get("wall_s") if python and python.get("ok") else None,
            "python_wall_scope": "whole standalone Python subprocess, including cold CDS retrieval and calculation",
            "python_bytes_on_disk": python.get("bytes_on_disk") if python and python.get("ok") else None,
            "python_loc": python.get("loc") if python and python.get("ok") else None,
        }
        rows.append(row)
    return {"rows": rows}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reference", type=Path, default=Path(__file__).resolve().parents[1] / "results/london-reference.json")
    parser.add_argument("--runs", type=Path, default=Path(__file__).resolve().parents[1] / "results/london-hydroinquire.jsonl")
    parser.add_argument("--python-runs", type=Path, default=Path(__file__).resolve().parents[1] / "results/london-python.jsonl")
    parser.add_argument("--out", type=Path, default=Path(__file__).resolve().parents[1] / "results/london-compare.json")
    args = parser.parse_args()
    reference = json.loads(args.reference.read_text())
    runs = [json.loads(line) for line in args.runs.read_text().splitlines() if line.strip()]
    python_runs = [json.loads(line) for line in args.python_runs.read_text().splitlines() if line.strip()] if args.python_runs.exists() else []
    result = compare(reference, runs, python_runs)
    args.out.write_text(json.dumps(result, indent=2) + "\n")
    print("id rung status error/bias MAE max|error| slope Δ/decade")
    for row in result["rows"]:
        print(row["id"], row["rung"], row["status"],
              row.get("signed_error", row.get("bias", "")), row.get("mae", ""),
              row.get("max_abs_error", ""), row.get("slope_diff_per_decade", ""))


if __name__ == "__main__":
    main()
