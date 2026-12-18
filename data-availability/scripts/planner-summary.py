"""Summarize planner JSONL runs in planner-grid order."""
import json
import os
import statistics
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
SOURCE = Path(sys.argv[1]) if len(sys.argv) > 1 else HERE.parent / "results/planner.jsonl"
OUTPUT = Path(os.environ.get("PLANNER_SUMMARY_JSON", HERE.parent / "results/planner-summary.json"))


def median(values):
    return statistics.median(values) if values else None


def p90(values):
    if not values:
        return None
    ordered = sorted(values)
    index = 0.9 * (len(ordered) - 1)
    low = int(index)
    return ordered[low] + (ordered[min(low + 1, len(ordered) - 1)] - ordered[low]) * (index - low)


def rate(rows, grade, kind=None):
    subset = [r for r in rows if kind is None or r.get("kind") == kind]
    correct = sum(bool(r.get("ok") and (r.get("grade") or {}).get(grade, {}).get("all")) for r in subset)
    return {"correct": correct, "n": len(subset), "rate": correct / len(subset) if subset else None}


def summarize(config, rows):
    timed = [r for r in rows if not r.get("unavailable")]
    seconds = lambda key: [r[key] / 1000 for r in timed if isinstance(r.get(key), (int, float))]
    return {
        "config": config["id"], "exp": config["exp"], "effort": config["effort"],
        "drafter": config["model"], "reviewer": config["criticModel"],
        "n_runs": len(rows), "plans_returned": sum(bool(r.get("ok")) for r in rows),
        "final_overall": rate(rows, "final"), "final_simple": rate(rows, "final", "simple"),
        "final_complex": rate(rows, "final", "complex"), "first_draft": rate(rows, "draft"),
        "disputed": sum(bool(r.get("disputed")) for r in rows),
        "unreviewed": sum(bool(r.get("unreviewed", False)) for r in rows),
        "median_plan_seconds": median(seconds("ms")), "p90_plan_seconds": p90(seconds("ms")),
        "median_draft_seconds": median(seconds("draftMs")),
        "median_review_seconds": median(seconds("reviewMs")),
        "median_rounds": median([r["rounds"] for r in rows if isinstance(r.get("rounds"), (int, float))]),
        "median_tokens": median([r["tokens"] for r in rows if isinstance(r.get("tokens"), (int, float))]),
    }


def main():
    configs = json.loads((HERE / "planner-grid.json").read_text())["configs"]
    ordered = list(dict.fromkeys(c["id"] for c in configs))
    by_id = {config_id: [] for config_id in ordered}
    with SOURCE.open() as stream:
        for line in stream:
            record = json.loads(line)
            if record.get("type") == "run" and record.get("config") in by_id:
                by_id[record["config"]].append(record)
    first = {c["id"]: c for c in reversed(configs)}
    result = [summarize(first[config_id], by_id[config_id]) for config_id in ordered]
    OUTPUT.write_text(json.dumps(result, indent=2) + "\n")

    def fraction(value):
        return f'{value["correct"]}/{value["n"]}'

    def number(value):
        return "—" if value is None else f"{value:.2f}"

    print("| exp | effort | drafter | reviewer | n runs | plans returned | final overall | final simple | final complex | first draft | disputed | unreviewed | median plan s | p90 plan s | median draft s | median review s | median rounds | median tokens |")
    print("| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
    for r in result:
        print("| " + " | ".join(map(str, [
            r["exp"], r["effort"], r["drafter"], r["reviewer"], r["n_runs"], r["plans_returned"],
            fraction(r["final_overall"]), fraction(r["final_simple"]), fraction(r["final_complex"]),
            fraction(r["first_draft"]), r["disputed"], r["unreviewed"], number(r["median_plan_seconds"]),
            number(r["p90_plan_seconds"]), number(r["median_draft_seconds"]), number(r["median_review_seconds"]),
            number(r["median_rounds"]), number(r["median_tokens"]),
        ])) + " |")


if __name__ == "__main__":
    main()
