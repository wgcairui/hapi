#!/usr/bin/env python3
import os
import plistlib
import socket
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import resident as R


class ResidentTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir="/tmp")
        self.addCleanup(tmp.cleanup)
        self.tmp = tmp.name
        self.staging = Path(self.tmp, "stage")
        self.sandbox = Path(self.tmp, "ws")
        self.staging.mkdir()
        self.sandbox.mkdir()
        self.linux = Path(self.tmp, "lin")
        self.linux.mkdir()

    def paths(self):
        return [self.staging / f"local.hapi.personal.{l}.plist" for l in R.LABELS]

    def load(self, i):
        return plistlib.loads(self.paths()[i].read_bytes())

    def tunnel_argv(self):
        linux = str(self.linux)
        return [
            sys.executable,
            R.RESIDENT,
            "ssh",
            "--host",
            "h.example",
            "--container",
            "ngx",
            "--linux-dir",
            linux,
        ]

    def test_gen(self):
        out = R.gen(
            str(self.staging),
            str(self.sandbox),
            "h.example",
            "ngx",
            str(self.linux),
            external="https://x.example",
        )
        self.assertEqual(len(out), 3)
        for p, l in zip(self.paths(), R.LABELS):
            d = self.load(R.LABELS.index(l))
            self.assertEqual(d["Label"], f"local.hapi.personal.{l}")
            self.assertTrue(d["RunAtLoad"] and d["KeepAlive"])
            self.assertEqual(d["ThrottleInterval"], 10)
        hub = self.load(0)
        self.assertEqual(
            hub["ProgramArguments"], [R.HAPI, "hub", "--host", "127.0.0.1", "--port", "13006", "--no-relay"]
        )
        self.assertEqual(hub["EnvironmentVariables"]["HAPI_API_URL"], f"http://127.0.0.1:{R.PORT}")
        self.assertEqual(hub["EnvironmentVariables"]["HAPI_PUBLIC_URL"], "https://x.example")
        self.assertEqual(hub["EnvironmentVariables"]["HAPI_HOME"], str(Path.home() / ".hapi-personal"))
        run = self.load(1)
        self.assertEqual(
            run["ProgramArguments"], [R.HAPI, "runner", "start-sync", "--workspace-root", str(self.sandbox)]
        )
        self.assertEqual(run["WorkingDirectory"], str(self.sandbox))
        tun = self.load(2)
        self.assertEqual(run["EnvironmentVariables"]["HAPI_PERSONAL_HARNESS"], "1")
        for service in (hub, tun):
            self.assertNotIn("HAPI_PERSONAL_HARNESS", service.get("EnvironmentVariables", {}))
        self.assertEqual(tun["ProgramArguments"], self.tunnel_argv())

    def test_gen_tunnel_user(self):
        R.gen(str(self.staging), str(self.sandbox), "h.example", "ngx", str(self.linux), user="me")
        tun = self.load(2)
        self.assertEqual(tun["ProgramArguments"], self.tunnel_argv() + ["--user", "me"])

    def test_ssh(self):
        cmd = R.ssh("h.example", str(self.linux), "ngx", "me")
        self.assertEqual(cmd[0], R.SSH)
        for opt in (
            "BatchMode=yes",
            "StrictHostKeyChecking=yes",
            "ExitOnForwardFailure=yes",
            "ServerAliveInterval=15",
            "ServerAliveCountMax=3",
            "ConnectTimeout=10",
        ):
            self.assertIn(opt, cmd)
        flag, host, script = cmd[-3:]
        self.assertEqual(host, "me@h.example")
        name = Path(flag.split(":")[0]).name
        self.assertEqual(flag, f"-R{self.linux}/{name}:127.0.0.1:13006")
        self.assertIn(f"/etc/nginx/acmeout/.hapi/{name}", script)
        self.assertIn(f"mv -Tf {name} hub.sock", script)

    def test_ssh_random_sockets(self):
        a = R.ssh("h", str(self.linux), "ngx")
        b = R.ssh("h", str(self.linux), "ngx")
        self.assertNotEqual(a, b)

    def test_validation(self):
        for bad in (
            {"staging": "relative"},
            {"sandbox": str(Path(self.tmp, "nope"))},
            {"host": "-evil"},
            {"host": "a..b"},
            {"host": "a;b"},
            {"container": "-x"},
            {"linux_dir": "relative"},
            {"linux_dir": str(self.tmp) + "/../x/../y"},
        ):
            kw = {
                "staging": str(self.staging),
                "sandbox": str(self.sandbox),
                "host": "h.example",
                "container": "ngx",
                "linux_dir": str(self.linux),
            }
            kw.update(bad)
            with self.assertRaises(SystemExit):
                R.gen(**kw)
        for bad in (
            {"host": ""},
            {"host": "-h"},
            {"container": "x;rm"},
            {"linux_dir": "rel"},
            {"linux_dir": "/a/../.."},
            {"user": "-u"},
            {"user": "u;w"},
        ):
            kw = {"host": "h.example", "linux_dir": str(self.linux), "container": "ngx"}
            kw.update(bad)
            with self.assertRaises(SystemExit):
                R.ssh(**kw)

    def test_failed_handoff_preserves_destination(self):
        for kind in ("socket", "file", "link"):
            with (
                self.subTest(kind=kind),
                socket.socket(socket.AF_UNIX) as old,
                socket.socket(socket.AF_UNIX) as temp,
            ):
                dest = self.linux / "hub.sock"
                if kind == "socket":
                    old.bind(str(dest))
                elif kind == "link":
                    dest.symlink_to("dangling")
                else:
                    dest.write_text("keep")
                inode = dest.lstat().st_ino
                flag, _, script = R.ssh("h", str(self.linux), "ngx")[-3:]
                src = Path(flag[2:].split(":")[0])
                temp.bind(str(src))
                # Simulate a permission failure. Never contact Docker.
                result = subprocess.run(["/bin/sh", "-c", "docker() { exit 42; }\n" + script], timeout=3)
                self.assertEqual(result.returncode, 42 if kind == "socket" else 1)
                self.assertEqual(dest.lstat().st_ino, inode)
                self.assertFalse(src.exists())
                dest.unlink()

    def test_tunnel_entrypoint(self):
        with mock.patch.object(R.os, "execv") as execute:
            R.main(["ssh", "--host", "h", "--container", "ngx", "--linux-dir", "/remote/.hapi"])
            execute.assert_called_once()
            self.assertEqual(execute.call_args.args[0], "/usr/bin/ssh")

    def test_refuse_overwrite_or_credentials(self):
        args = [self.staging, self.sandbox, "h", "ngx", "/remote/.hapi"]
        with self.assertRaises(SystemExit):
            R.gen(*args, external="https://u:password@example.org")
        R.gen(*args)
        with self.assertRaises(FileExistsError):
            R.gen(*args)

    def test_cli_gen(self):
        p = subprocess.run(
            [
                sys.executable,
                R.RESIDENT,
                "gen",
                "--staging",
                str(self.staging),
                "--sandbox",
                str(self.sandbox),
                "--host",
                "h.example",
                "--container",
                "ngx",
                "--linux-dir",
                str(self.linux),
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(len(p.stdout.splitlines()), 3)
        # Never run real ssh: only gen goes through the CLI in tests.
        self.assertEqual(R.SSH, "/usr/bin/ssh")


if __name__ == "__main__":
    unittest.main()
