#!/usr/bin/env python3
"""Figure 10: score HydroInquire (local model + app) and Gemini (its own script) against the
same London reference, with times. No data is fetched.

python3 -I cs1_grade.py [--hydroinquire ..] [--gemini ..] [--reference ..] [--python-runs ..] [--out ..]
"""
import argparse
import json
import re
import statistics
from pathlib import Path

RESULTS = Path(__file__).resolve().parents[1] / "results"

# Shape of each answer, the quantity (for units) and the tolerance that counts as correct
# (temperature 0.5 K, RH 2 %, wind 0.3 m/s, rain 10 % of the mean month;
# trend 0.1 K/decade and spread 0.2 K are the same call for derived numbers).
SPEC = {
    "q1": ("scalar", "temp", 0.5), "q2": ("scalar", "temp", 0.5),
    "q3": ("month", "rain", 0.10), "q4": ("trend", "tempdiff", 0.1),
    "q5": ("doy", "temp", 0.5), "q6": ("scalar", "wind", 0.3),
    "q7": ("scalar", "rh", 2.0), "q8": ("date", "temp", 0.5),
    "q9": ("month", "tempdiff", 0.2), "q10": ("winter", "temp", 0.5),
}
MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
MIN_COVERAGE = 0.9


# ---------- units ----------

def _unit(units):
    u = (units or "").strip().lower().replace("°", "deg").replace("º", "deg")
    return re.sub(r"\s+", " ", u)


def convert(value, units, qty):
    """Value in the reference's units, and whether the units had to be guessed."""
    u = _unit(units)
    if qty in ("temp", "tempdiff"):
        if re.search(r"\bk\b|kelvin", u):
            return value, False
        if re.search(r"degf|fahrenheit|\bf\b", u):
            return ((value - 32) * 5 / 9 + 273.15 if qty == "temp" else value * 5 / 9), False
        if re.search(r"degc|celsius|\bc\b", u):
            return (value + 273.15 if qty == "temp" else value), False
        if qty == "temp":
            return (value + 273.15 if value < 150 else value), True
        return value, True
    if qty == "rain":
        if re.search(r"\bmm\b|millimet", u):
            return value, False
        if re.search(r"\bcm\b", u):
            return value * 10, False
        if re.search(r"\bin\b|inch", u):
            return value * 25.4, False
        if re.search(r"\bm\b|metre|meter", u):
            return value * 1000, False
        return value, True
    if qty == "wind":
        if re.search(r"km ?/ ?h|km h|kph|kmh", u):
            return value / 3.6, False
        if re.search(r"mph|mi/h", u):
            return value * 0.44704, False
        if re.search(r"knot|\bkn\b|\bkt\b", u):
            return value * 0.514444, False
        if re.search(r"m ?/ ?s|m s|ms-1|m s\^-1", u):
            return value, False
        return value, True
    if qty == "rh":
        if "%" in u or "percent" in u:
            return value, False
        if "fraction" in u or value <= 1.5:
            return value * 100, "fraction" not in u
        return value, True
    raise ValueError(qty)


# ---------- keys ----------

def month_key(label):
    s = str(label).strip().lower()
    for i, m in enumerate(MONTHS):
        if re.search(rf"\b{m}", s):
            return i + 1
    m = re.search(r"\d{4}-(\d{1,2})\b", s)
    if m:
        return int(m.group(1))
    if re.fullmatch(r"\d{1,2}", s) and 1 <= int(s) <= 12:
        return int(s)
    return None


def date_key(label, year):
    s = str(label).strip().lower()
    m = re.search(r"(\d{4})-(\d{1,2})-(\d{1,2})", s)
    if m:
        return f"{int(m.group(1)):04d}-{int(m.group(2)):02d}-{int(m.group(3)):02d}"
    month = month_key(s) if any(m in s for m in MONTHS) else None
    day = re.search(r"\b(\d{1,2})(st|nd|rd|th)?\b", s)
    if month and day:
        return f"{year:04d}-{month:02d}-{int(day.group(1)):02d}"
    m = re.fullmatch(r"(\d{1,2})-(\d{1,2})", s)
    if m:
        return f"{year:04d}-{int(m.group(1)):02d}-{int(m.group(2)):02d}"
    return None


_LEAP_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]


def _doy_to_mmdd(doy):
    for month, days in enumerate(_LEAP_DAYS, start=1):
        if doy <= days:
            return month * 100 + doy
        doy -= days
    return None


def doy_keys(labels):
    """Calendar-day labels -> MMDD ints (the reference's keys). Plain integers are read as
    MMDD when every one is a valid MMDD, else as day of year (a leap-year calendar)."""
    out = {}
    plain = [str(l).strip() for l in labels if re.fullmatch(r"\d{1,4}", str(l).strip())]
    valid_mmdd = all(1 <= int(p) // 100 <= 12 and 1 <= int(p) % 100 <= _LEAP_DAYS[int(p) // 100 - 1]
                     for p in plain if int(p) >= 101) and all(int(p) >= 101 for p in plain)
    for label in labels:
        s = str(label).strip().lower()
        key = None
        m = re.fullmatch(r"(?:\d{4}-)?(\d{1,2})-(\d{1,2})", s)
        if m:
            key = int(m.group(1)) * 100 + int(m.group(2))
        elif re.fullmatch(r"\d{1,4}", s):
            key = int(s) if valid_mmdd else _doy_to_mmdd(int(s))
        elif any(mo in s for mo in MONTHS):
            day = re.search(r"\b(\d{1,2})\b", s)
            if day:
                key = month_key(s) * 100 + int(day.group(1))
        out[label] = key
    return out


def winter_keys(labels, ref_end_years):
    """Winter labels -> end year (Dec 2010 - Feb 2011 is 2011)."""
    out, plain = {}, {}
    for label in labels:
        s = str(label).strip()
        m = re.search(r"(\d{4})\s*[–\-/]\s*(\d{2,4})", s)
        if m:
            out[label] = int(m.group(1)) + 1
        elif re.fullmatch(r"(?:djf|winter)?\s*\d{4}", s.lower()):
            year = int(re.search(r"\d{4}", s).group(0))
            if s.lower().startswith("djf"):
                out[label] = year
            else:
                plain[label] = year
        else:
            out[label] = None
    if plain:
        # A bare year can name the December or the February: take the reading that matches more.
        as_end = sum(y in ref_end_years for y in plain.values())
        as_start = sum(y + 1 in ref_end_years for y in plain.values())
        for label, year in plain.items():
            out[label] = year + 1 if as_start > as_end else year
    return out


def year_key(label):
    m = re.search(r"\b(\d{4})\b", str(label))
    return int(m.group(1)) if m else None


# ---------- answers ----------

def slope_per_decade(series):
    years = sorted(series)
    mx = statistics.fmean(years)
    my = statistics.fmean(series[y] for y in years)
    return 10 * sum((x - mx) * (series[x] - my) for x in years) / sum((x - mx) ** 2 for x in years)


def flatten(answer):
    """One level of a nested answer: {"series": {...}, "slope": x} -> both kinds of entry."""
    if not isinstance(answer, dict):
        return answer
    flat = {}
    for key, value in answer.items():
        if isinstance(value, dict):
            flat.update(value)
        elif isinstance(value, (int, float)) and not isinstance(value, bool):
            flat[key] = value
    return flat


def normalise(qid, answer, units, reference_keys):
    """Answer -> (value or {key: value}, units_guessed, problem)."""
    shape, qty, _ = SPEC[qid]
    answer = flatten(answer)
    if shape == "scalar":
        if isinstance(answer, dict) and len(answer) == 1:
            answer = next(iter(answer.values()))
        if not isinstance(answer, (int, float)) or isinstance(answer, bool):
            return None, False, "expected one number"
        value, guessed = convert(float(answer), units, qty)
        return value, guessed, None
    if shape == "trend":
        u = _unit(units)
        if isinstance(answer, dict):
            named = {k: v for k, v in answer.items() if re.search(r"slope|trend|rate", str(k), re.I)}
            if named:
                key, value = next(iter(named.items()))
                per = "decade" if "decade" in str(key).lower() or "decade" in u else "year"
                guessed = not re.search(r"decade|year|yr|annum|/a\b", str(key).lower() + " " + u)
                v, g = convert(float(value), units, "tempdiff")
                return (v if per == "decade" else v * 10), guessed or g, None
            series = {year_key(k): v for k, v in answer.items() if year_key(k) is not None}
            if len(series) < 2:
                return None, False, "no slope and no yearly series"
            v, g = convert(slope_per_decade(series), units, "tempdiff")
            return v, g, None
        if not isinstance(answer, (int, float)):
            return None, False, "expected a slope or a yearly series"
        per_decade = "decade" in u
        guessed = not re.search(r"decade|year|yr|annum|/a\b", u)
        v, g = convert(float(answer), units, "tempdiff")
        return (v if per_decade else v * 10), guessed or g, None
    if not isinstance(answer, dict):
        return None, False, "expected labelled values"
    labels = list(answer)
    if shape == "month":
        keys = {label: month_key(label) for label in labels}
    elif shape == "date":
        year = int(str(next(iter(reference_keys)))[:4])
        keys = {label: date_key(label, year) for label in labels}
    elif shape == "doy":
        keys = doy_keys(labels)
    elif shape == "winter":
        keys = winter_keys(labels, set(reference_keys))
    else:
        raise ValueError(shape)
    out, guessed = {}, False
    for label, key in keys.items():
        if key is None or not isinstance(answer[label], (int, float)):
            continue
        value, g = convert(float(answer[label]), units, qty)
        out[key] = value
        guessed = guessed or g
    if not out:
        return None, guessed, "no labels could be read"
    return out, guessed, None


def reference_for(qid, reference, python_runs):
    """Reference in canonical keys; q10 from its Python script (no xarray reference)."""
    shape = SPEC[qid][0]
    if qid == "q10":
        run = next((r for r in python_runs if r["id"] == "q10" and r.get("ok")), None)
        if not run:
            return None
        series = run["output"]["series"]
        keys = winter_keys(list(series), set())
        return {keys[label]: value for label, value in series.items()}
    ref = reference.get(qid)
    if not ref or ref.get("status") != "ok":
        return None
    answer = ref["answer"]
    if shape == "scalar":
        return answer
    if shape == "trend":
        return 10 * answer["slope_per_year"]
    if shape == "month":
        return {month_key(k): v for k, v in answer.items()}
    if shape == "date":
        return dict(answer)
    if shape == "doy":
        return {int(k): v for k, v in answer["threshold"].items()}
    raise ValueError(shape)


def score(qid, measured, ref):
    shape, qty, tol = SPEC[qid]
    if shape in ("scalar", "trend"):
        diff = measured - ref
        return {"measured": measured, "reference": ref, "diff": diff, "correct": abs(diff) <= tol}
    keys = sorted(set(ref) & set(measured))
    coverage = len(keys) / len(ref)
    if not keys:
        return {"coverage": 0.0, "correct": False, "missing": len(ref)}
    errors = [measured[k] - ref[k] for k in keys]
    mae = statistics.fmean(abs(e) for e in errors)
    limit = tol * statistics.fmean(abs(v) for v in ref.values()) if qty == "rain" else tol
    return {"coverage": coverage, "matched": len(keys), "missing": len(ref) - len(keys),
            "bias": statistics.fmean(errors), "mae": mae, "max_abs_error": max(map(abs, errors)),
            "limit": limit, "correct": coverage >= MIN_COVERAGE and mae <= limit}


# ---------- the two sides ----------

def hydroinquire_answer(response):
    clim = response.get("climatology")
    if clim and clim.get("keys"):
        return {str(k): v for k, v in zip(clim["keys"], clim["values"]) if v is not None}
    series = response.get("series")
    if isinstance(series, list) and series:
        return {s["label"]: s["value"] for s in series if s.get("value") is not None and not s.get("failed")}
    values = response.get("values") or []
    return values[0] if len(values) == 1 else None


def latest(records, pred):
    found = {}
    for rec in records:
        if pred(rec):
            found[rec["id"]] = rec
    return found


def grade(hydroinquire_runs, gemini_runs, reference, python_runs):
    hydroinquire = latest(hydroinquire_runs, lambda r: r.get("autoRung") or r.get("planStatus") == "plan-failed"
                   or r.get("rung") == "none")
    gemini = latest(gemini_runs, lambda r: True)
    rows = []
    for qid in SPEC:
        ref = reference_for(qid, reference, python_runs)
        row = {"id": qid, "reference_source": "python script" if qid == "q10" else "xarray reference"}
        w = hydroinquire.get(qid)
        if w:
            side = {"status": w["status"], "rung": w.get("rung"),
                    "planner_correct": w.get("plan", {}).get("verdict", {}).get("final", {}).get("all"),
                    "time_s": (w.get("totalMs") or 0) / 1000, "reason": w.get("reason")}
            if w["status"] == "ok" and ref is not None:
                r = w["response"]
                value, guessed, problem = normalise(qid, hydroinquire_answer(r), r.get("units"), ref if isinstance(ref, dict) else {})
                side.update(units=r.get("units"), units_guessed=guessed, problem=problem)
                if value is not None:
                    side.update(score(qid, value, ref))
            row["hydroinquire"] = side
        g = gemini.get(qid)
        if g:
            side = {"status": g["status"], "time_s": (g.get("totalMs") or 0) / 1000,
                    "cap_s": (g.get("capMs") or 0) / 1000, "rounds": len(g.get("rounds", [])),
                    "usd": g.get("usd"), "model_version": g.get("modelVersion")}
            if g["status"] == "ok" and ref is not None:
                a = g["answer"]
                value, guessed, problem = normalise(qid, a.get("answer"), a.get("units"), ref if isinstance(ref, dict) else {})
                side.update(units=a.get("units"), region=a.get("region"), notes=a.get("notes"),
                            units_guessed=guessed, problem=problem)
                if value is not None:
                    side.update(score(qid, value, ref))
                else:
                    side["correct"] = False
            row["gemini"] = side
        rows.append(row)
    return {"rows": rows}


def _fmt(side):
    if not side:
        return "-"
    out = f"{side['status']:<9} {side['time_s']:8.1f}s"
    if "correct" in side:
        err = side.get("diff", side.get("mae"))
        out += f" {'right' if side['correct'] else 'WRONG'}" + (f" ({err:+.3f})" if err is not None else "")
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--hydroinquire", type=Path, default=RESULTS / "cs1-hydroinquire-cold.jsonl")
    parser.add_argument("--gemini", type=Path, default=RESULTS / "cs1-gemini.jsonl")
    parser.add_argument("--reference", type=Path, default=RESULTS / "london-reference.json")
    parser.add_argument("--python-runs", type=Path, default=RESULTS / "london-python.jsonl")
    parser.add_argument("--out", type=Path, default=RESULTS / "cs1-compare.json")
    args = parser.parse_args()
    read = lambda p: [json.loads(l) for l in p.read_text().splitlines() if l.strip()] if p.exists() else []
    result = grade(read(args.hydroinquire), read(args.gemini), json.loads(args.reference.read_text()),
                   read(args.python_runs))
    args.out.write_text(json.dumps(result, indent=2) + "\n")
    print(f"{'id':<4} {'HydroInquire':<36} Gemini")
    for row in result["rows"]:
        print(f"{row['id']:<4} {_fmt(row.get('hydroinquire')):<36} {_fmt(row.get('gemini'))}")


if __name__ == "__main__":
    main()
