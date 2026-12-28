#!/usr/bin/env python3
"""Offline CLI: generate launchd plists + build the tunnel ssh command for hapi-personal."""

import argparse
import os
import plistlib
import re
import sys
import uuid
from pathlib import Path

LABELS = ("hub", "runner", "tunnel")
PORT, HTTPS = 13006, "https://example.invalid"
HAPI = str(Path.home() / ".hapi-personal" / "hapi")
RESIDENT = os.path.abspath(__file__)
SSH = "/usr/bin/ssh"

# Strict single-shell-token validation: no traversal, no leading dash, no shell metachars.
_TOKEN = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*")
_URL = re.compile(r"https://[A-Za-z0-9][A-Za-z0-9._-]*(?::[0-9]+)?(?:/[A-Za-z0-9._/-]*)?")


def _param(v, what, absolute=False):
    pattern = r"/[A-Za-z0-9_./-]+" if absolute else _TOKEN
    if not v or not re.fullmatch(pattern, v) or ".." in v or (absolute and (v.endswith("/") or len(v) > 85)):
        raise SystemExit(f"error: invalid {what}: {v!r}")
    return v


def _abs_dir(p, what):
    p = Path(p).expanduser()
    if not p.is_absolute() or not p.is_dir():
        raise SystemExit(f"error: {what} must be an existing absolute directory: {p}")
    return str(p)


def _plist(label, program_args, sandbox=None, external=None):
    env = {
        "PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
        "HAPI_HOME": str(Path.home() / ".hapi-personal"),
        "HAPI_API_URL": f"http://127.0.0.1:{PORT}",
        "HAPI_IOS_PUSH": "off",
        "HAPI_ANDROID_PUSH": "off",
        "HAPI_PUBLIC_URL": external or HTTPS,
    }
    d = {
        "Label": f"local.hapi.personal.{label}",
        "ProgramArguments": program_args,
        "RunAtLoad": True,
        "KeepAlive": True,
        "ThrottleInterval": 10,
        "Umask": 0o077,
        "EnvironmentVariables": env,
    }
    if label == "runner":
        env["HAPI_PERSONAL_HARNESS"] = "1"
    if sandbox:
        d["WorkingDirectory"] = sandbox
    return d


def gen(staging, sandbox, host, container, linux_dir, user=None, external=None):
    staging, sandbox = _abs_dir(staging, "--staging"), _abs_dir(sandbox, "--sandbox")
    host = _param(host, "--host")
    container = _param(container, "--container")
    linux_dir = _param(linux_dir, "--linux-dir", absolute=True)
    if user:
        user = _param(user, "--user")
    if external and not _URL.fullmatch(external):
        raise SystemExit(f"error: invalid --external-url: {external!r}")
    tunnel = [
        sys.executable,
        RESIDENT,
        "ssh",
        "--host",
        host,
        "--container",
        container,
        "--linux-dir",
        linux_dir,
    ]
    if user:
        tunnel += ["--user", user]
    plists = (
        ("hub", [HAPI, "hub", "--host", "127.0.0.1", "--port", str(PORT), "--no-relay"], None),
        ("runner", [HAPI, "runner", "start-sync", "--workspace-root", sandbox], sandbox),
        ("tunnel", tunnel, None),
    )
    out = []
    for label, args, wd in plists:
        p = Path(staging) / f"local.hapi.personal.{label}.plist"
        with p.open("xb") as f:
            plistlib.dump(_plist(label, args, wd, external), f)
        out.append(str(p))
    return out


def ssh(host, linux_dir, container, user=None):
    """Build the exact argv for the reverse tunnel. Never executed by tests."""
    host = _param(host, "--host")
    container = _param(container, "--container")
    linux_dir = _param(linux_dir, "--linux-dir", absolute=True)
    if user:
        user = _param(user, "--user")
    name = uuid.uuid4().hex[:12] + ".sock"
    sock = f"{linux_dir}/{name}"
    script = f"""set -eu
cd {linux_dir}
test -S {name}
trap 'rm -f {name}' EXIT
test ! -L hub.sock
test ! -e hub.sock || test -S hub.sock
docker exec {container} sh -ec 'chgrp nginx "$1"; chmod 660 "$1"' sh /etc/nginx/acmeout/.hapi/{name}
mv -Tf {name} hub.sock
exec tail --pid=$PPID -f /dev/null"""
    cmd = [
        SSH,
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "BatchMode=yes",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "ConnectTimeout=10",
        "-S",
        "none",
        "-T",
        f"-R{sock}:127.0.0.1:{PORT}",
    ]
    cmd.append(f"{user}@{host}" if user else host)
    cmd.append(script)
    return cmd


def main(argv=None):
    ap = argparse.ArgumentParser(prog="resident.py")
    sub = ap.add_subparsers(dest="cmd", required=True)
    g = sub.add_parser("gen")
    g.add_argument("--staging", required=True)
    g.add_argument("--sandbox", required=True)
    g.add_argument("--host", required=True)
    g.add_argument("--container", required=True)
    g.add_argument("--linux-dir", required=True)
    g.add_argument("--user")
    g.add_argument("--external-url")
    s = sub.add_parser("ssh")
    s.add_argument("--host", required=True)
    s.add_argument("--container", required=True)
    s.add_argument("--linux-dir", required=True)
    s.add_argument("--user")
    a = ap.parse_args(argv)
    if a.cmd == "gen":
        for p in gen(a.staging, a.sandbox, a.host, a.container, a.linux_dir, a.user, a.external_url):
            print(p)
    else:
        os.execv(SSH, ssh(a.host, a.linux_dir, a.container, a.user))


if __name__ == "__main__":
    main(sys.argv[1:])
