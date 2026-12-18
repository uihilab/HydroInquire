"""harness/measure.py - what one baseline run cost.

Every baseline script (python baselines/<tool>.py <id>) wraps its query in
`Measure` and finishes with `emit`. The same NIC counter wraps HydroInquire's Node
process (`run_subprocess`), so both sides have one independent byte count.

Measured, per run, in a FRESH python process:
  wall_ms             time.perf_counter() around the `with` block
  peak_wset_bytes     psutil.Process().memory_info().peak_wset (Windows), read at exit;
                      falls back to rss where peak_wset does not exist
  client_http_bytes   HTTP body bytes counted at the client:
                        - aiohttp (s3fs, gcsfs, fsspec HTTPFileSystem): bytes fed into
                          each response StreamReader (see _Counter.install)
                        - requests/urllib3 (Herbie): HTTPResponse.read / read_chunked
  client_http_requests  number of responses seen by the hooks above
  nic_recv_delta_bytes  psutil.net_io_counters(pernic=True) bytes_recv delta,
                        loopback excluded. Includes TLS and header overhead, and
                        anything else the machine downloads meanwhile, so run on
                        an idle machine.

The setup (imports, opening a store lazily) belongs INSIDE the `with` block:
the process is fresh, and an expert's script pays for them.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import psutil

SCHEMA = "bench-compare/result/1"

RAW_DIR = Path(os.environ.get(
    "BENCH_RAW_DIR", str(Path(__file__).resolve().parents[2] / "rerun" / "raw")))
WORK_DIR = Path(os.environ.get(
    "BENCH_WORK_DIR", str(Path(__file__).resolve().parents[2] / "rerun" / "work")))

# Directories a baseline must use for anything it caches, so run_all.py can
# empty them before every run. Use cache_dir("fsspec") / cache_dir("herbie").
# "refs" (kerchunk reference files) is NOT emptied between the build and the
# query phase of one round; run_all.py wipes it when it starts a round's build.
CACHE_KINDS = ("fsspec", "herbie")


def cache_dir(kind: str) -> Path:
    p = WORK_DIR / kind
    p.mkdir(parents=True, exist_ok=True)
    return p


def refs_dir() -> Path:
    return cache_dir("refs")


def clear_caches() -> dict:
    """Empty every cache directory. Returns {kind: entries_before} for the log."""
    before = {}
    for kind in CACHE_KINDS:
        d = WORK_DIR / kind
        before[kind] = sum(1 for _ in d.rglob("*")) if d.exists() else 0
        if d.exists():
            shutil.rmtree(d, ignore_errors=True)
        d.mkdir(parents=True, exist_ok=True)
    return before


def count_cache_entries() -> dict:
    return {k: (sum(1 for _ in (WORK_DIR / k).rglob("*")) if (WORK_DIR / k).exists() else 0)
            for k in CACHE_KINDS}


def load_resolved(query_id: str) -> dict:
    """The resolved query for q<N>, as resolve.mjs writes it."""
    with open(RAW_DIR / f"resolved-{query_id}.json", encoding="utf-8") as f:
        return json.load(f)


def nic_recv() -> int:
    """Bytes received on every non-loopback interface since boot."""
    total = 0
    for name, c in psutil.net_io_counters(pernic=True).items():
        if "loopback" in name.lower() or name.lower() in ("lo", "lo0"):
            continue
        total += c.bytes_recv
    return total


class _Counter:
    def __init__(self):
        self.bytes = 0
        self.requests = 0
        self._installed = False
        self._undo = []

    def install(self):
        if self._installed:
            return
        self._installed = True
        counter = self

        # --- aiohttp (s3fs, gcsfs, fsspec HTTP) --------------------------------
        # A TraceConfig's on_response_chunk_received fires only for ClientResponse.read(),
        # not for the streamed reads aiobotocore and gcsfs use (measured: 0 bytes counted
        # for an s3fs range read), so body bytes are counted where they enter the
        # response payload instead: StreamReader.feed_data. In a client-only process
        # every StreamReader is a response body. Requests are counted by a TraceConfig.
        try:
            import aiohttp
            from aiohttp import streams

            orig_feed = streams.StreamReader.feed_data

            def _feed(self_, data, *a, **kw):
                counter.bytes += len(data)
                return orig_feed(self_, data, *a, **kw)

            streams.StreamReader.feed_data = _feed
            self._undo.append(lambda: setattr(streams.StreamReader, "feed_data", orig_feed))

            async def _on_end(session, ctx, params):
                counter.requests += 1

            orig_init = aiohttp.ClientSession.__init__

            def _init(self_, *a, **kw):
                tc = aiohttp.TraceConfig()
                tc.on_request_end.append(_on_end)
                traces = list(kw.get("trace_configs") or [])
                traces.append(tc)
                kw["trace_configs"] = traces
                orig_init(self_, *a, **kw)

            aiohttp.ClientSession.__init__ = _init
            self._undo.append(lambda: setattr(aiohttp.ClientSession, "__init__", orig_init))
        except ImportError:
            pass

        # --- requests / urllib3 (Herbie) --------------------------------------
        try:
            from urllib3.response import HTTPResponse

            orig_read = HTTPResponse.read
            orig_chunked = HTTPResponse.read_chunked

            def _read(self_, *a, **kw):
                data = orig_read(self_, *a, **kw)
                if data:
                    counter.bytes += len(data)
                return data

            def _read_chunked(self_, *a, **kw):
                for chunk in orig_chunked(self_, *a, **kw):
                    counter.bytes += len(chunk)
                    yield chunk

            HTTPResponse.read = _read
            HTTPResponse.read_chunked = _read_chunked
            self._undo.append(lambda: setattr(HTTPResponse, "read", orig_read))
            self._undo.append(lambda: setattr(HTTPResponse, "read_chunked", orig_chunked))

            # count requests: one per send()
            import requests.adapters
            orig_send = requests.adapters.HTTPAdapter.send

            def _send(self_, *a, **kw):
                counter.requests += 1
                return orig_send(self_, *a, **kw)

            requests.adapters.HTTPAdapter.send = _send
            self._undo.append(lambda: setattr(requests.adapters.HTTPAdapter, "send", orig_send))
        except ImportError:
            pass

    def uninstall(self):
        for u in reversed(self._undo):
            u()
        self._undo.clear()
        self._installed = False


class Measure:
    """with Measure(tool, query_id, phase="query") as m: ...  then emit(m, answer=...)."""

    def __init__(self, tool: str, query_id: str, phase: str = "query", round_: int | None = None):
        self.tool, self.query_id, self.phase = tool, query_id, phase
        self.round = int(os.environ.get("BENCH_ROUND", round_ or 1))
        self.counter = _Counter()
        self.error = None

    def __enter__(self):
        self.counter.install()
        self.caches_at_start = count_cache_entries()
        self._nic0 = nic_recv()
        self._t0 = time.perf_counter()
        return self

    def __exit__(self, exc_type, exc, tb):
        self.wall_ms = (time.perf_counter() - self._t0) * 1000
        self.nic_delta = nic_recv() - self._nic0
        mi = psutil.Process().memory_info()
        self.peak_wset = getattr(mi, "peak_wset", mi.rss)
        self.counter.uninstall()
        if exc is not None:
            self.error = f"{exc_type.__name__}: {exc}"
        return False   # never swallow: a failing baseline must fail loudly


def result_record(m: Measure, answer: dict | None, extra: dict | None = None) -> dict:
    rec = {
        "schema": SCHEMA, "tool": m.tool, "id": m.query_id, "round": m.round,
        "phase": m.phase,                       # "query" | "reference_build"
        "ok": m.error is None and answer is not None,
        "error": m.error,
        "answer": answer,                       # value, or values and shape for a per-cell map, and units
        "time": {"wall_ms": m.wall_ms},
        "peak_wset_bytes": m.peak_wset,
        "client_http_bytes": m.counter.bytes,
        "client_http_requests": m.counter.requests,
        "nic_recv_delta_bytes": m.nic_delta,
        "caches_entries_at_start": m.caches_at_start,
        "host": {"python": sys.version.split()[0], "platform": sys.platform},
    }
    if extra:
        rec.update(extra)
    return rec


def emit(m: Measure, answer: dict | None, extra: dict | None = None) -> dict:
    """Print the result JSON as the LAST stdout line and write it to --out if given."""
    rec = result_record(m, answer, extra)
    out = None
    if "--out" in sys.argv:
        out = sys.argv[sys.argv.index("--out") + 1]
        Path(out).write_text(json.dumps(rec), encoding="utf-8")
    print(json.dumps(rec))
    return rec


def answer_from_array(values, units: str | None, factor: float = 1.0) -> dict:
    """Whole-area answer (scalar) or a per-cell map. `values` may be a numpy array/scalar."""
    import numpy as np
    a = np.asarray(values, dtype="float64") * factor
    if a.ndim == 0 or a.size == 1:
        v = float(a.reshape(-1)[0])
        return {"shape": [1], "units": units, "value": None if v != v else v, "values": None}
    f = a[np.isfinite(a)]
    return {
        "shape": list(a.shape), "units": units, "value": None,
        "values": [None if x != x else float(x) for x in a.reshape(-1)],
        "summary": {"count": int(f.size), "min": float(f.min()), "max": float(f.max()),
                    "mean": float(f.mean())},
    }


# ---------------------------------------------------------------------------
# Wrapping another process (HydroInquire's Node process, or any baseline run_all starts)
# ---------------------------------------------------------------------------
def run_subprocess(cmd: list[str], env: dict | None = None, cwd: str | None = None,
                   poll_s: float = 0.02) -> dict:
    """Run cmd; return wall time, NIC delta, polled peak working set of the process tree."""
    e = dict(os.environ)
    e.update(env or {})
    e.setdefault("PYTHONUTF8", "1")
    nic0 = nic_recv()
    t0 = time.perf_counter()
    p = subprocess.Popen(cmd, env=e, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                         text=True, encoding="utf-8", errors="replace")
    peak = 0
    try:
        root = psutil.Process(p.pid)
    except psutil.NoSuchProcess:
        root = None
    # drain pipes on threads so a chatty child cannot block
    import threading
    bufs = {"out": [], "err": []}

    def drain(stream, key):
        for line in stream:
            bufs[key].append(line)
    ths = [threading.Thread(target=drain, args=(p.stdout, "out"), daemon=True),
           threading.Thread(target=drain, args=(p.stderr, "err"), daemon=True)]
    for t in ths:
        t.start()
    while p.poll() is None:
        try:
            procs = [root] + root.children(recursive=True) if root else []
            tot = 0
            for pr in procs:
                try:
                    tot += pr.memory_info().rss
                except psutil.Error:
                    pass
            peak = max(peak, tot)
        except psutil.Error:
            pass
        time.sleep(poll_s)
    for t in ths:
        t.join(timeout=5)
    wall = (time.perf_counter() - t0) * 1000
    return {
        "returncode": p.returncode, "wall_ms": wall,
        "nic_recv_delta_bytes": nic_recv() - nic0,
        "polled_peak_tree_rss_bytes": peak,
        "stdout": "".join(bufs["out"]), "stderr": "".join(bufs["err"]),
    }


def last_json_line(text: str) -> dict | None:
    for line in reversed(text.strip().splitlines()):
        line = line.strip()
        if line.startswith("{") and line.endswith("}"):
            try:
                return json.loads(line)
            except json.JSONDecodeError:
                continue
    return None
