import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from importlib.machinery import SourceFileLoader
import unittest
from unittest import mock

REPO = Path(__file__).resolve().parent.parent
CLI = REPO / "bin/collie"
BUN = shutil.which("bun")


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def layout_mods(value):
    if isinstance(value, dict):
        return ({value["mod"]} if isinstance(value.get("mod"), str) else set()).union(
            *(layout_mods(child) for key, child in value.items() if key != "mod")
        )
    if isinstance(value, list):
        return set().union(*(layout_mods(child) for child in value))
    return set()


class InstallTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="collie-test-")
        self.base = Path(self.temporary.name)
        self.home = self.base / "home"
        self.root = self.base / "root"
        self.source = self.base / "source"
        self.fake_bin = self.base / "fake-bin"
        self.make_source()
        self.make_dependencies()

    def tearDown(self):
        self.temporary.cleanup()

    def make_source(self):
        self.source.mkdir()
        for directory in ("bin", "layouts", "templates", "defaults", "lib", "core", "design", "mods", "kernel", "plugins", "service", "protocol", "vendor"):
            if (REPO / directory).exists():
                shutil.copytree(REPO / directory, self.source / directory)
        shutil.copy2(REPO / "addons.json", self.source / "addons.json")
        shutil.copy2(REPO / "install.sh", self.source / "install.sh")
        addons = json.loads((self.source / "addons.json").read_text())
        for mod in addons["mods"]:
            target = self.source / "mods" / mod / "main.js"
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(f"export const mod = {json.dumps(mod)};\n")

    def make_dependencies(self):
        self.fake_bin.mkdir()
        task = self.fake_bin / "herdr-task"
        task.write_text("#!/bin/sh\necho 'herdr-task 3.1.33'\n")
        task.chmod(0o755)
        for name in ("bun", "git"):
            path = self.fake_bin / name
            path.write_text("#!/bin/sh\nexit 0\n")
            path.chmod(0o755)
        shepherdr = self.root / ".config/herdr-app/data/shepherdr/installed.json"
        shepherdr.parent.mkdir(parents=True)
        shepherdr.write_text(json.dumps({"version": "3.1.33"}))
        addons = json.loads((self.source / "addons.json").read_text())
        own_mods = set(addons["mods"])
        layout = json.loads((self.source / "layouts/collie.json").read_text())
        for mod in (layout_mods(layout) | set(addons["needs"])) - own_mods:
            (self.root / ".config/herdr-app/mods" / mod).mkdir(parents=True, exist_ok=True)

    def run_cli(self, *args, source=None, expected=0, input_text=None):
        environment = os.environ.copy()
        environment.update({"HOME": str(self.home), "PATH": f"{self.fake_bin}:/usr/bin:/bin"})
        result = subprocess.run(
            [sys.executable, str((source or self.source) / "bin/collie"), *map(str, args)],
            text=True,
            input=input_text,
            capture_output=True,
            env=environment,
            timeout=20,
            check=False,
        )
        self.assertEqual(
            result.returncode,
            expected,
            msg=f"stdout:\n{result.stdout}\nstderr:\n{result.stderr}",
        )
        return result

    def install(self, *extra, expected=0):
        return self.run_cli("install", "--root", self.root, "--yes", *extra, expected=expected)

    def test_fresh_install_manifest_and_doctor_are_green(self):
        self.install()
        manifest_path = self.root / ".config/herdr-app/installed.collie.json"
        manifest = json.loads(manifest_path.read_text())
        self.assertEqual(manifest["source"], str(self.source.resolve()))
        self.assertGreater(len(manifest["files"]), 5)
        for relative, expected in manifest["files"].items():
            self.assertEqual(sha256(self.root / relative), expected)
        for role in ("coordinator.md", "driver.md"):
            self.assertTrue((self.root / ".local/share/collie/templates" / role).is_file())
        for role in ("reviewer.md", "verifier.md"):
            self.assertTrue((self.root / ".config/collie/roles" / role).is_file())
        self.assertGreater(len(list((self.root / ".config/collie/playbooks").glob("*.md"))), 0)
        self.assertFalse((self.root / ".local/share/collie/templates/assistant.md").exists())
        self.assertFalse((self.root / ".local/share/collie/templates/dev").exists())
        self.assertTrue((self.root / ".local/bin/collie").is_file())
        helper = self.root / ".local/bin/collie-sync"
        self.assertTrue(helper.is_file())
        self.assertTrue(os.access(helper, os.X_OK))
        secret = self.root / ".local/bin/collie-secret"
        self.assertTrue(secret.is_file())
        self.assertTrue(os.access(secret, os.X_OK))
        self.assertTrue((self.root / ".config/herdr-app/bin/collie-secret").is_file())
        self.assertTrue((self.root / ".local/share/collie/service/main.ts").is_file())
        self.assertTrue((self.root / ".local/share/collie/protocol/invariants.mjs").is_file())
        # The Inbox and Receipt reads are `collie inbox` / `collie receipts` now, and the mods read
        # them through the client: neither has a binary of its own any more.
        self.assertFalse((self.root / ".config/herdr-app/bin/collie-receipts").exists())
        self.assertFalse((self.root / ".config/herdr-app/bin/collie-inbox").exists())
        # No transport module of its own any more: the mods read the service through the client.
        self.assertFalse((self.root / ".config/herdr-app/bin/collie_service.py").exists())
        self.assertFalse((self.root / ".local/bin/collie-task").exists())
        task = self.root / ".config/herdr-app/bin/collie-task"
        self.assertTrue(task.is_file())
        self.assertTrue(os.access(task, os.X_OK))
        self.assertTrue((self.root / ".local/share/collie/vendor/herdr-task/herdr_task/store.py").is_file())
        self.assertFalse((self.root / ".local/share/collie/vendor/herdr-task/herdr_task/github.py").exists())
        self.assertFalse((self.root / ".local/share/collie/vendor/herdr-task/herdr_task/ghnews.py").exists())
        self.assertEqual(
            (self.root / ".local/state/collie/ruleset.json").read_bytes(),
            (self.source / "protocol/fixtures/ruleset.json").read_bytes(),
        )
        self.assertFalse(self.home.exists())
        result = self.run_cli("doctor", "--root", self.root)
        self.assertIn("doctor: all checks passed", result.stdout)

    def stale_service(self):
        """A process that looks like this root's service, and an api.json naming older code."""
        entry = self.root / ".local/share/collie/service/main.ts"
        api = self.root / ".local/state/collie/api.json"
        api.parent.mkdir(parents=True, exist_ok=True)
        api.write_text(json.dumps({"host": "127.0.0.1", "port": 8787, "code_mtime": entry.stat().st_mtime * 1000 - 600_000}))
        process = subprocess.Popen(
            [sys.executable, "-c", "import time; time.sleep(60)", str(entry)],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        self.addCleanup(process.wait)
        self.addCleanup(process.kill)
        return process, entry, api

    def test_install_restarts_a_service_that_predates_it(self):
        self.install()
        # A stand-in `bun`: it names the code it loaded, then stays up like a service.
        (self.fake_bin / "bun").write_text(
            "#!/bin/sh\n"
            'python3 - "$1" <<\'PY\'\n'
            "import json, pathlib, sys, time\n"
            "entry = pathlib.Path(sys.argv[1])\n"
            "state = entry.parents[4] / '.local/state/collie'\n"
            "state.mkdir(parents=True, exist_ok=True)\n"
            "(state / 'api.json').write_text(json.dumps({'host': '127.0.0.1', 'port': 8787,"
            " 'code_mtime': entry.stat().st_mtime * 1000}))\n"
            "time.sleep(60)\n"
            "PY\n"
        )
        (self.fake_bin / "bun").chmod(0o755)
        stale, entry, api = self.stale_service()
        result = self.install()
        # The old process is gone, a new one runs the installed entry, and doctor is green.
        running = subprocess.run(["pgrep", "-f", str(entry)], capture_output=True, text=True).stdout.split()
        self.assertNotIn(str(stale.pid), running)
        self.assertTrue(running, "no service is running after the restart")
        self.assertIn("doctor: all checks passed", result.stdout)
        self.assertGreaterEqual(json.loads(api.read_text())["code_mtime"], entry.stat().st_mtime * 1000 - 1000)

    def test_install_leaves_a_stale_service_alone_when_told_not_to(self):
        self.install()
        stale, entry, _ = self.stale_service()
        result = self.install("--no-restart")
        self.assertIn(str(stale.pid), subprocess.run(["pgrep", "-f", str(entry)], capture_output=True, text=True).stdout)
        self.assertIn("predates the installed code", result.stdout)

    def test_doctor_says_a_service_that_predates_the_install_is_stale(self):
        self.install()
        entry = self.root / ".local/share/collie/service/main.ts"
        api = self.root / ".local/state/collie/api.json"
        # `service_running` asks pgrep for this entry path, so the stand-in carries it.
        stand_in = subprocess.Popen(
            [sys.executable, "-c", "import sys, time; time.sleep(60)", str(entry)],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        try:
            self.addCleanup(stand_in.wait)
            self.addCleanup(stand_in.kill)
            installed_ms = entry.stat().st_mtime * 1000
            # Loaded what is installed: fresh.
            api.write_text(json.dumps({"host": "127.0.0.1", "port": 8787, "code_mtime": installed_ms}))
            fresh = self.run_cli("doctor", "--root", self.root)
            self.assertIn("running service loaded the installed code", fresh.stdout)
            # Loaded the code from before the install: stale, and doctor has to fail.
            api.write_text(json.dumps({"host": "127.0.0.1", "port": 8787, "code_mtime": installed_ms - 60_000}))
            stale = self.run_cli("doctor", "--root", self.root, expected=1)
            self.assertIn("running service predates the installed code", stale.stdout)
        finally:
            stand_in.kill()

    def test_installed_query_commands_reach_the_service(self):
        self.install()
        environment = os.environ.copy()
        environment.update({"HOME": str(self.root), "PATH": f"{self.fake_bin}:/usr/bin:/bin"})
        # The Inbox and Receipt reads are subcommands of the one CLI, and they fail by saying the
        # service is not there — not by failing to import anything.
        for args in (["inbox"], ["receipts"]):
            result = subprocess.run(
                [sys.executable, str(self.root / ".config/herdr-app/bin/collie"), *args],
                capture_output=True, text=True, env=environment, timeout=20, check=False,
            )
            self.assertNotIn("ModuleNotFoundError", result.stderr)
            self.assertRegex(result.stderr, "the collie API is not running")

    def test_installed_task_lifecycle_commands(self):
        self.install()
        task = self.root / ".config/herdr-app/bin/collie-task"
        environment = os.environ.copy()
        environment.update({"HOME": str(self.root), "PATH": f"{self.fake_bin}:/usr/bin:/bin"})
        for command in ("add", "list", "show", "start", "status", "ready", "accept", "done"):
            result = subprocess.run(
                [sys.executable, str(task), command, "--help"],
                capture_output=True, text=True, env=environment, timeout=20, check=False,
            )
            self.assertEqual(result.returncode, 0, msg=f"{command}:\n{result.stdout}\n{result.stderr}")
        for command in ("merge", "fix", "review", "review-more", "reviewed", "verified", "reopen", "plan", "resume"):
            result = subprocess.run(
                [sys.executable, str(task), command, "--help"],
                capture_output=True, text=True, env=environment, timeout=20, check=False,
            )
            self.assertEqual(result.returncode, 2, msg=f"removed command {command} is still registered")

    def test_installed_task_cli_loads_without_source_tree(self):
        self.install()
        helper = self.root / ".local/bin/collie"
        environment = os.environ.copy()
        environment.update({"HOME": str(self.root), "PATH": f"{self.fake_bin}:/usr/bin:/bin"})
        result = subprocess.run(
            [sys.executable, str(helper), "task", "list", "--help"],
            capture_output=True, text=True, env=environment, timeout=20, check=False,
        )
        self.assertEqual(result.returncode, 0, msg=f"stdout:\n{result.stdout}\nstderr:\n{result.stderr}")
        self.assertIn("list", result.stdout)

    def test_installed_reply_cli_loads_without_source_tree(self):
        self.install()
        reply = self.root / ".local/bin/collie"
        environment = os.environ.copy()
        environment.update({"HOME": str(self.root), "PATH": f"{self.fake_bin}:/usr/bin:/bin"})
        result = subprocess.run(
            [sys.executable, str(reply), "reply", "--root", str(self.root), "--request-id", "req_test", "--option", "later", "--turn-id", "turn_test"],
            capture_output=True, text=True, env=environment, timeout=20, check=False,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertRegex(result.stderr, "the collie API is not running")
        self.assertNotIn("Cannot find module", result.stderr)

    def test_installed_task_cli_finds_protocol_and_reports_missing_installation(self):
        self.install()
        protocol = self.root / ".local/share/collie/protocol/task-commands.json"
        self.assertTrue(protocol.is_file())
        environment = os.environ.copy()
        environment.update({"HOME": str(self.root), "PATH": f"{self.fake_bin}:/usr/bin:/bin"})
        result = subprocess.run(
            [sys.executable, str(self.root / ".local/bin/collie"), "task", "list", "--json"],
            capture_output=True, text=True, env=environment, timeout=20, check=False,
        )
        self.assertNotIn("FileNotFoundError", result.stderr)
        self.assertIn("the collie API is not running", result.stderr)

        protocol.unlink()
        result = subprocess.run(
            [sys.executable, str(self.root / ".local/bin/collie"), "task", "list", "--json"],
            capture_output=True, text=True, env=environment, timeout=20, check=False,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("Traceback", result.stderr)
        self.assertIn("task command protocol is not installed", result.stderr)

    def test_installed_task_help_uses_the_installed_adapter(self):
        self.install()
        environment = os.environ.copy()
        environment.update({"HOME": str(self.root), "PATH": f"{self.fake_bin}:/usr/bin:/bin"})
        for command in ("list", "ready"):
            result = subprocess.run(
                [sys.executable, str(self.root / ".local/bin/collie"), "task", command, "--help"],
                capture_output=True, text=True, env=environment, timeout=20, check=False,
            )
            self.assertEqual(result.returncode, 0, msg=f"{command}:\n{result.stdout}\n{result.stderr}")
            self.assertIn("usage:", result.stdout)
            self.assertNotIn("Traceback", result.stderr)

    def test_installed_task_protocol_reports_invalid_json(self):
        self.install()
        protocol = self.root / ".local/share/collie/protocol/task-commands.json"
        protocol.write_text("{")
        environment = os.environ.copy()
        environment.update({"HOME": str(self.root), "PATH": f"{self.fake_bin}:/usr/bin:/bin"})
        result = subprocess.run(
            [sys.executable, str(self.root / ".local/bin/collie"), "task", "list", "--json"],
            capture_output=True, text=True, env=environment, timeout=20, check=False,
        )
        self.assertEqual(result.returncode, 2)
        self.assertIn("cannot read task command protocol", result.stderr)
        self.assertNotIn("Traceback", result.stderr)

    def load_cli(self):
        spec = importlib.util.spec_from_loader(
            "collie_install_cli", SourceFileLoader("collie_install_cli", str(self.source / "bin/collie"))
        )
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def test_service_start_waits_for_health_and_checks_json(self):
        cli = self.load_cli()
        args = argparse.Namespace(root=self.root.resolve())
        healthy = subprocess.CompletedProcess([], 0, stdout="[]\n", stderr="")
        with (
            mock.patch.object(cli.Path, "home", return_value=self.root.resolve()),
            mock.patch.object(cli, "service_control", return_value=0),
            mock.patch.object(cli, "service_health", side_effect=[(False, {"error": "starting"}), (True, {})]) as health,
            mock.patch.object(cli.subprocess, "run", return_value=healthy) as run,
            mock.patch.object(time, "sleep") as sleep,
        ):
            self.assertEqual(cli.service_start(args), 0)
        self.assertEqual(health.call_count, 2)
        sleep.assert_called_once()
        command = run.call_args.args[0]
        self.assertEqual(command[-4:], ["--root", str(self.root.resolve()), "list", "--json"])

    def test_service_start_keeps_isolated_root_offline(self):
        cli = self.load_cli()
        args = argparse.Namespace(root=self.root)
        with (
            mock.patch.object(cli, "service_control", return_value=0),
            mock.patch.object(cli, "service_health") as health,
            mock.patch.object(cli.subprocess, "run") as run,
        ):
            self.assertEqual(cli.service_start(args), 0)
        health.assert_not_called()
        run.assert_not_called()

    @unittest.skipUnless(BUN, "bun is required for the runtime smoke test")
    def test_installed_background_service_starts(self):
        self.install()
        state = self.root / ".local/state/collie"
        environment = os.environ.copy()
        environment.update({
            "HOME": str(self.root),
            "HERDR_INBOX_STATE": str(state),
            "HERDR_INBOX_RULESET": str(state / "ruleset.json"),
        })
        process = subprocess.Popen(
            [BUN, str(self.root / ".local/share/collie/service/main.ts")],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=environment,
        )
        try:
            stdout, stderr = process.communicate(timeout=2)
            self.fail(f"service exited early: {process.returncode}\n{stdout}\n{stderr}")
        except subprocess.TimeoutExpired:
            process.terminate()
            stdout, stderr = process.communicate(timeout=5)
        self.assertIn("collie service ready", stderr)
        self.assertTrue((state / "incoming").is_dir())

    def test_install_sh_and_dry_run(self):
        environment = os.environ.copy()
        environment.update({"HOME": str(self.home), "PATH": f"{self.fake_bin}:/usr/bin:/bin"})
        dry = subprocess.run(
            [str(self.source / "install.sh"), "--root", str(self.root), "--dry-run"],
            capture_output=True,
            text=True,
            env=environment,
            check=False,
        )
        self.assertEqual(dry.returncode, 0, dry.stderr)
        self.assertFalse((self.root / ".config/herdr-app/installed.collie.json").exists())
        self.assertFalse((self.root / ".config/herdr-core").exists())
        self.install()

    def test_update_replaces_unmodified_file_and_keeps_backup(self):
        self.install()
        relative = ".config/herdr-app/layouts/collie.json"
        target = self.root / relative
        original = target.read_bytes()
        layout = json.loads((self.source / "layouts/collie.json").read_text())
        layout["title"] = "v2"
        (self.source / "layouts/collie.json").write_text(json.dumps(layout))
        self.run_cli("update", "--root", self.root, "--yes")
        self.assertEqual(json.loads(target.read_text())["title"], "v2")
        backups = list((self.root / ".config/herdr-app/.collie-backup").glob("*/layouts/collie.json"))
        self.assertTrue(any(path.read_bytes() == original for path in backups))
        manifest = json.loads((self.root / ".config/herdr-app/installed.collie.json").read_text())
        self.assertEqual(manifest["files"][relative], sha256(target))

    def test_modified_file_gets_new_and_doctor_fails(self):
        self.install()
        target = self.root / ".config/herdr-app/layouts/collie.json"
        local = json.loads(target.read_text())
        local["local"] = True
        target.write_text(json.dumps(local))
        incoming = json.loads((self.source / "layouts/collie.json").read_text())
        incoming["title"] = "upstream"
        (self.source / "layouts/collie.json").write_text(json.dumps(incoming))
        self.run_cli("update", "--root", self.root, "--yes", expected=1)
        self.assertTrue(json.loads(target.read_text())["local"])
        self.assertEqual(json.loads(target.with_name("collie.json.new").read_text())["title"], "upstream")
        result = self.run_cli("doctor", "--root", self.root, expected=1)
        self.assertIn("pending update", result.stdout)

    def test_herdr_generated_stubs_are_neither_installed_nor_tracked(self):
        (self.source / "mods/collie-inbox/gpui-kit.d.ts").write_text("// written by herdr\n")
        (self.source / "mods/collie-inbox/jsconfig.json").write_text("{}\n")
        self.install()
        self.assertFalse((self.root / ".config/herdr-app/mods/collie-inbox/gpui-kit.d.ts").exists())
        self.assertFalse((self.root / ".config/herdr-app/mods/collie-inbox/jsconfig.json").exists())
        manifest = json.loads((self.root / ".config/herdr-app/installed.collie.json").read_text())
        self.assertNotIn(".config/herdr-app/mods/collie-inbox/gpui-kit.d.ts", manifest["files"])
        self.assertNotIn(".config/herdr-app/mods/collie-inbox/jsconfig.json", manifest["files"])

    def test_a_file_no_longer_shipped_is_left_on_disk_and_untracked(self):
        self.install()
        relative = ".config/herdr-app/mods/collie-inbox/main.js"
        target = self.root / relative
        target.write_text("export const mod = 'mine';\n")
        (self.source / "mods/collie-inbox/main.js").unlink()
        result = self.run_cli("update", "--root", self.root, "--yes")
        self.assertIn("untrack", result.stdout)
        self.assertEqual(target.read_text(), "export const mod = 'mine';\n")
        manifest = json.loads((self.root / ".config/herdr-app/installed.collie.json").read_text())
        self.assertNotIn(relative, manifest["files"])
        self.run_cli("doctor", "--root", self.root)

    def test_unmanaged_conflict_requires_adopt_and_is_backed_up(self):
        target = self.root / ".config/herdr-app/layouts/collie.json"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text('{"mine": true}\n')
        self.install(expected=2)
        self.assertEqual(json.loads(target.read_text()), {"mine": True})
        self.install("--adopt")
        backups = list((self.root / ".config/herdr-app/.collie-backup").glob("*/layouts/collie.json"))
        self.assertTrue(any(json.loads(path.read_text()) == {"mine": True} for path in backups))

    def test_keys_keep_and_ours(self):
        addons_path = self.source / "addons.json"
        addons = json.loads(addons_path.read_text())
        addons["keys"] = {"ctrl-shift-l": "layout inbox"}
        addons_path.write_text(json.dumps(addons))
        keys = self.root / ".config/herdr-app/keys.json"
        keys.write_text(json.dumps({"ctrl-shift-l": "mine", "existing": 1}))
        self.install("--keys", "keep")
        self.assertEqual(json.loads(keys.read_text())["ctrl-shift-l"], "mine")
        self.run_cli("update", "--root", self.root, "--yes", "--keys", "ours")
        self.assertEqual(json.loads(keys.read_text()), {"ctrl-shift-l": "layout inbox", "existing": 1})

    def test_keys_ask_requires_and_accepts_explicit_choice(self):
        addons_path = self.source / "addons.json"
        addons = json.loads(addons_path.read_text())
        addons["keys"] = {"ctrl-shift-l": "layout inbox"}
        addons_path.write_text(json.dumps(addons))
        keys = self.root / ".config/herdr-app/keys.json"
        keys.write_text(json.dumps({"ctrl-shift-l": "mine"}))
        self.install(expected=2)
        self.assertEqual(json.loads(keys.read_text())["ctrl-shift-l"], "mine")
        self.run_cli("install", "--root", self.root, input_text="o\ny\n")
        self.assertEqual(json.loads(keys.read_text())["ctrl-shift-l"], "layout inbox")

    def test_missing_dependency_stops_before_writes(self):
        (self.fake_bin / "bun").unlink()
        result = self.install(expected=2)
        self.assertIn("missing dependency", result.stderr)
        self.assertFalse((self.root / ".config/herdr-app/installed.collie.json").exists())
        self.assertFalse((self.root / ".config/herdr-core").exists())

    def test_uninstall_removes_clean_files_and_preserves_modified(self):
        self.install()
        layout = self.root / ".config/herdr-app/layouts/collie.json"
        template = self.root / ".local/share/collie/templates/coordinator.md"
        template.write_text("local notes\n")
        self.run_cli("uninstall", "--root", self.root, "--dry-run")
        self.assertTrue(layout.exists())
        self.run_cli("uninstall", "--root", self.root, "--yes")
        self.assertFalse(layout.exists())
        self.assertEqual(template.read_text(), "local notes\n")
        manifest = json.loads((self.root / ".config/herdr-app/installed.collie.json").read_text())
        self.assertIn(".local/share/collie/templates/coordinator.md", manifest["files"])
        self.assertTrue((self.root / ".local/state/collie").exists())

    def test_install_replaces_old_shep_chat_hooks(self):
        path = self.root / ".claude/settings.json"
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps({"hooks": {"SessionStart": [{"hooks": [
            {"type": "command", "command": "sh '/Users/x/.config/herdr-app/mods/chat/session-note.sh'", "timeout": 10},
            {"type": "command", "command": "echo keep", "timeout": 1},
        ]}]}}))
        self.install()
        data = json.loads(path.read_text())
        commands = [h.get("command", "") for e in data["hooks"]["SessionStart"] for h in e.get("hooks", [])]
        self.assertFalse(any("/mods/chat/session-note.sh" in c for c in commands))
        self.assertTrue(any("/mods/collie-chat/session-note.sh" in c for c in commands))
        self.assertIn("echo keep", commands)

    def test_sync_check_dry_run_and_copy(self):
        library = self.source / "lib/shared.js"
        library.parent.mkdir(exist_ok=True)
        library.write_text("export const value = 1;\n")
        copies = self.source / "lib/COPIES"
        copies.write_text(copies.read_text() + "shared.js: collie-inbox\n")
        environment = os.environ.copy()
        environment["HOME"] = str(self.home)
        command = [sys.executable, str(self.source / "bin/collie-sync"), "--root", str(self.source)]
        check = subprocess.run(command + ["--check"], capture_output=True, env=environment, check=False)
        self.assertEqual(check.returncode, 1)
        dry = subprocess.run(command + ["--dry-run"], capture_output=True, env=environment, check=False)
        self.assertEqual(dry.returncode, 0)
        copied = self.source / "mods/collie-inbox/lib/shared.js"
        self.assertFalse(copied.exists())
        subprocess.run(command, capture_output=True, env=environment, check=True)
        self.assertEqual(copied.read_text(), library.read_text())
        subprocess.run(command + ["--check"], capture_output=True, env=environment, check=True)


if __name__ == "__main__":
    unittest.main()
