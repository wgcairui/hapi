#!/usr/bin/env python3
"""Generate ONE optional macOS LaunchAgent plist for the personal dispatcher to stdout.

Usage: python3 dispatcher.py <absolute path to bun> <absolute path to worker.js>
Prints the plist XML only. Never touches launchctl or writes files.
"""

import os
import plistlib
import sys
from pathlib import Path

LABEL = "local.hapi.personal.dispatcher"
HAPI_HOME = Path.home() / ".hapi-personal"


def _path(v, what):
    p = Path(v)
    if not p.is_absolute() or ".." in p.parts or v.endswith("/") or len(v) > 4096:
        raise SystemExit(f"error: {what} must be an absolute path: {v!r}")
    return str(p)


def plist(bun, worker):
    return {
        "Label": LABEL,
        "ProgramArguments": [bun, worker],
        "RunAtLoad": True,
        "KeepAlive": True,
        "ThrottleInterval": 10,
        "Umask": 0o077,
        # Fixed environment: no secrets or other variables inherited from the caller.
        "EnvironmentVariables": {
            "PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
            "HAPI_HOME": str(HAPI_HOME),
        },
        "WorkingDirectory": str(HAPI_HOME),
    }


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if len(argv) != 2:
        raise SystemExit("usage: python3 dispatcher.py <bun> <worker.js>")
    out = getattr(sys.stdout, "buffer", sys.stdout)
    plistlib.dump(plist(_path(argv[0], "bun"), _path(argv[1], "worker.js")), out)


if __name__ == "__main__":
    main()
