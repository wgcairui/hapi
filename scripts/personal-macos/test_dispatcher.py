#!/usr/bin/env python3
import io
import os
import plistlib
import subprocess
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import dispatcher as D


def run_cli(*args):
    p = subprocess.run(
        [sys.executable, "-B", os.path.join(HERE, "dispatcher.py"), *args],
        capture_output=True,
        text=True,
        check=False,
    )
    return p


class DispatcherTests(unittest.TestCase):
    def test_plist(self):
        d = D.plist("/opt/homebrew/bin/bun", "/Users/x/.hapi-personal/worker.js")
        self.assertEqual(d["Label"], "local.hapi.personal.dispatcher")
        self.assertEqual(d["ProgramArguments"], ["/opt/homebrew/bin/bun", "/Users/x/.hapi-personal/worker.js"])
        self.assertTrue(d["RunAtLoad"])
        self.assertTrue(d["KeepAlive"])
        self.assertEqual(d["ThrottleInterval"], 10)
        self.assertEqual(d["Umask"], 0o077)
        self.assertEqual(d["WorkingDirectory"], os.path.expanduser("~/.hapi-personal"))
        env = d["EnvironmentVariables"]
        self.assertEqual(env["PATH"], "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin")
        self.assertEqual(env["HAPI_HOME"], os.path.expanduser("~/.hapi-personal"))
        # Fixed env only: no inherited secrets leak into the plist.
        self.assertEqual(set(env), {"PATH", "HAPI_HOME"})

    def test_cli_stdout_is_valid_plist(self):
        p = run_cli("/opt/homebrew/bin/bun", "/tmp/worker.js")
        self.assertEqual(p.returncode, 0)
        self.assertEqual(p.stderr, "")
        d = plistlib.loads(p.stdout.encode())
        self.assertEqual(d["Label"], "local.hapi.personal.dispatcher")

    def test_cli_rejects_bad_paths(self):
        for args in (
            [],
            ["only-one"],
            ["a", "b", "c"],
            ["../bun", "/tmp/worker.js"],
            ["bun", "/tmp/worker.js"],
            ["/tmp/../bun", "/tmp/worker.js"],
            ["/opt/bun", "/tmp/worker/"],
        ):
            p = run_cli(*args)
            self.assertNotEqual(p.returncode, 0, args)
            self.assertNotEqual(p.stderr, "", args)

    def test_module_dump_targets_stdout(self):
        raw = io.BytesIO()
        holder = type("S", (), {"buffer": raw})()
        with mock_stdout(holder):
            D.main(["/bun", "/worker.js"])
        self.assertEqual(plistlib.loads(raw.getvalue())["Label"], D.LABEL)


class mock_stdout:
    def __init__(self, buf):
        self.buf, self.old = buf, None

    def __enter__(self):
        self.old = sys.stdout
        sys.stdout = self.buf
        return self.buf

    def __exit__(self, *a):
        sys.stdout = self.old


if __name__ == "__main__":
    unittest.main()
