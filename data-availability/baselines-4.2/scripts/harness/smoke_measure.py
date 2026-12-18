"""Checks measure.py: reads files of known size anonymously and compares the
client-side byte count with the network-card count.

    python harness/smoke_measure.py
"""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from harness import measure

KEY = "noaa-hrrr-bdp-pds/hrrr.20240101/conus/hrrr.t00z.wrfsfcf01.grib2"
URL = "https://noaa-hrrr-bdp-pds.s3.amazonaws.com/hrrr.20240101/conus/hrrr.t00z.wrfsfcf01.grib2"
N = 3_000_000

with measure.Measure("smoke", "none") as m:
    import s3fs, requests
    fs = s3fs.S3FileSystem(anon=True)
    a = fs.cat_file(KEY, start=0, end=N)                    # aiohttp path (aiobotocore)
    r = requests.get(URL, headers={"Range": f"bytes=0-{N-1}"}, timeout=60)  # requests path
    b = r.content
rec = measure.emit(m, {"shape": [1], "units": None, "value": float(len(a) + len(b))},
                   {"expected_body_bytes": len(a) + len(b)})
print(f"s3fs got {len(a)} B, requests got {len(b)} B, expected {len(a)+len(b)} B", file=sys.stderr)
print(f"client_http_bytes={rec['client_http_bytes']}  nic_delta={rec['nic_recv_delta_bytes']}  "
      f"ratio={rec['nic_recv_delta_bytes']/max(1,rec['client_http_bytes']):.3f}  "
      f"requests={rec['client_http_requests']}  peak_wset={rec['peak_wset_bytes']/1e6:.0f} MB  wall={rec['time']['wall_ms']:.0f} ms",
      file=sys.stderr)
