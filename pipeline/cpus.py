"""How the pipeline spreads work over the host's CPUs."""

import os
from pathlib import Path

_CPU_ROOT = Path("/sys/devices/system/cpu")


def physical_cpus(root: Path = _CPU_ROOT) -> list[int]:
    """One logical CPU per physical core this process may run on.

    Hyperthread siblings share a core's vector units, so numeric code gains
    nothing from a second thread there. Numbering differs between machines
    (siblings are 0,1 on the pipeline host but 0,4 on others), so it is
    read from sysfs. Where that is missing, every allowed CPU counts.
    """
    try:
        allowed = sorted(os.sched_getaffinity(0))
    except AttributeError:  # macOS
        return list(range(os.cpu_count() or 1))
    seen: set[str] = set()
    cpus = []
    for cpu in allowed:
        try:
            siblings = (root / f"cpu{cpu}/topology/thread_siblings_list").read_text().strip()
        except OSError:
            siblings = str(cpu)
        if siblings not in seen:
            seen.add(siblings)
            cpus.append(cpu)
    return cpus


def pinned_openmp_env(base: dict[str, str] | None = None) -> dict[str, str]:
    """An environment that gives OpenMP one pinned thread per physical core.

    Hyperthread siblings compete for one vector unit, and threads that move
    between cores or sleep at every barrier cost about 10% on the pipeline
    host.
    libgomp reads these variables only when it loads, and pinning applies to
    the whole process, so they are for a subprocess. Values already set win.
    """
    env = dict(os.environ if base is None else base)
    if any(name in env for name in ("OMP_PLACES", "OMP_PROC_BIND", "OMP_NUM_THREADS")):
        return env
    cpus = physical_cpus()
    env["OMP_NUM_THREADS"] = str(len(cpus))
    env["OMP_PLACES"] = ",".join(f"{{{cpu}}}" for cpu in cpus)
    env["OMP_PROC_BIND"] = "close"
    env.setdefault("OMP_WAIT_POLICY", "active")
    return env


def default_workers() -> int:
    """Worker processes for grid work: PARALLEL_HOURS, else one per CPU up to 8.

    Decoding GRIBs is integer code, which does gain from hyperthreads. Each
    worker holds about 600 MB of grids; set PARALLEL_HOURS lower where memory
    is short. On the pipeline host 8 workers also keep the CPU at full clock,
    which 4 do not.
    """
    env_value = os.environ.get("PARALLEL_HOURS")
    if env_value:
        return max(1, int(env_value))
    return max(1, min(8, os.cpu_count() or 1))
