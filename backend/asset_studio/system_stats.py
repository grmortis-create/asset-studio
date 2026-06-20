"""Live machine telemetry for the persistent status bar:
CPU, RAM, disk, and per-GPU VRAM/util/temp via ``nvidia-smi``.

Everything degrades gracefully: no GPU, no psutil, or no nvidia-smi all return
sensible empty values instead of raising.
"""
from __future__ import annotations

import shutil
import subprocess
from functools import lru_cache

from .config import DATA_DIR
from .models import DiskStat, GPUStat, SystemStats

try:
    import psutil
except Exception:  # pragma: no cover
    psutil = None  # type: ignore


@lru_cache(maxsize=1)
def _nvidia_smi_path() -> str | None:
    return shutil.which("nvidia-smi")


def _gpu_stats() -> list[GPUStat]:
    exe = _nvidia_smi_path()
    if not exe:
        return []
    query = "index,name,memory.total,memory.used,utilization.gpu,temperature.gpu,power.draw"
    try:
        out = subprocess.run(
            [exe, f"--query-gpu={query}", "--format=csv,noheader,nounits"],
            capture_output=True,
            text=True,
            timeout=4,
        )
    except Exception:
        return []
    gpus: list[GPUStat] = []
    for line in out.stdout.strip().splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) < 7:
            continue

        def _f(x: str) -> float:
            try:
                return float(x)
            except ValueError:
                return 0.0

        gpus.append(
            GPUStat(
                index=int(_f(parts[0])),
                name=parts[1],
                vram_total_mb=_f(parts[2]),
                vram_used_mb=_f(parts[3]),
                util_percent=_f(parts[4]),
                temperature_c=_f(parts[5]) or None,
                power_w=_f(parts[6]) or None,
            )
        )
    return gpus


def collect() -> SystemStats:
    s = SystemStats()
    if psutil:
        s.cpu_percent = psutil.cpu_percent(interval=None)
        s.cpu_cores = psutil.cpu_count(logical=True) or 0
        vm = psutil.virtual_memory()
        s.ram_total_gb = round(vm.total / 1e9, 2)
        s.ram_used_gb = round(vm.used / 1e9, 2)
        s.ram_percent = vm.percent
        try:
            du = psutil.disk_usage(str(DATA_DIR))
            s.disk = DiskStat(
                path=str(DATA_DIR),
                total_gb=round(du.total / 1e9, 1),
                used_gb=round(du.used / 1e9, 1),
                free_gb=round(du.free / 1e9, 1),
                percent=du.percent,
            )
        except Exception:
            pass
    s.gpus = _gpu_stats()
    return s


# warm psutil's cpu_percent baseline (first call always returns 0.0)
if psutil:
    try:
        psutil.cpu_percent(interval=None)
    except Exception:
        pass
