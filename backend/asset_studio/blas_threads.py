"""Load NumPy with a small thread pool, in the long-lived backend only.

OpenBLAS (inside NumPy, and again inside SciPy) reserves a work buffer for EVERY processor core the
moment it loads. On a 32-core PC that was 0.8 GB for each of the two, held for as long as the
Studio was open. Four threads reserve about a sixth of it, and the backend's own maths is just as
fast: a 1200 x 1200 product took 9 ms against 8.

The limit is REMOVED again after the import. Everything the backend starts inherits its
environment — agents, terminals, the user's own scripts — and those must keep all their cores.
"""
from __future__ import annotations

import os

_NAME = "OPENBLAS_NUM_THREADS"

if _NAME not in os.environ:                  # a value the user chose is left alone
    os.environ[_NAME] = "4"
    try:
        import numpy  # noqa: F401
        try:
            import scipy.linalg  # noqa: F401 — SciPy carries its own copy of OpenBLAS
        except Exception:
            pass
    except Exception:
        pass
    finally:
        os.environ.pop(_NAME, None)
