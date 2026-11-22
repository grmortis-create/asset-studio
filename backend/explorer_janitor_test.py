"""Which Explorer processes the cleaner ends: only windowless, older-than-2-minutes factory leftovers.
Pure: no real process is touched.

Run: backend/.venv/Scripts/python.exe backend/explorer_janitor_test.py
"""
import os
import sys

os.environ["ASSET_STUDIO_SECONDARY"] = "1"
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from asset_studio import explorer_janitor as J  # noqa: E402

passed = failed = 0


def check(name, cond, extra=""):
    global passed, failed
    if cond:
        passed += 1
        print("  PASS  " + name)
    else:
        failed += 1
        print("  FAIL  " + name + (("  :: " + str(extra)) if extra else ""))


NOW = 10_000.0
F = r"C:\WINDOWS\explorer.exe /factory,{75dff2b7-6936-4c06-a8bb-676a7b00b24b} -Embedding"
procs = [
    {"pid": 1, "name": "explorer.exe", "cmdline": r"C:\WINDOWS\Explorer.EXE", "created": 0},          # the shell
    {"pid": 2, "name": "explorer.exe", "cmdline": F, "created": 0},                                    # old, no window
    {"pid": 3, "name": "explorer.exe", "cmdline": F, "created": 0},                                    # old, has a window
    {"pid": 4, "name": "explorer.exe", "cmdline": F, "created": NOW - 30},                             # just started
    {"pid": 5, "name": "Explorer.EXE", "cmdline": F.upper(), "created": 0},                            # case does not matter
    {"pid": 6, "name": "chrome.exe", "cmdline": F, "created": 0},                                      # not explorer
    {"pid": 7, "name": "explorer.exe", "cmdline": r"C:\WINDOWS\explorer.exe /factory,{ceff45ee-c862-41de-aee2-a022c81eda92} -Embedding", "created": 0},  # another factory kind
]
got = J.leftovers(procs, visible={1, 3}, now=NOW)
check("an old windowless factory Explorer is ended", 2 in got, got)
check("...in any letter case", 5 in got, got)
check("the desktop's own Explorer is never ended", 1 not in got, got)
check("a factory Explorer with an open window is kept", 3 not in got, got)
check("one that started less than 2 minutes ago is kept", 4 not in got, got)
check("other programs are never touched", 6 not in got, got)
check("another factory kind is kept", 7 not in got, got)
check("exactly the two leftovers", sorted(got) == [2, 5], got)
check("no processes: nothing to do", J.leftovers([], set(), NOW) == [])

print("\n  %d passed, %d failed" % (passed, failed))
sys.exit(1 if failed else 0)
