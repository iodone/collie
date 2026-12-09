import importlib
import importlib.machinery
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from types import SimpleNamespace
from unittest import mock

REPO = Path(__file__).resolve().parent.parent
CLI = REPO / "bin/collie-task"
PUBLIC_CLI = REPO / "bin/collie"
VENDOR = REPO / "vendor/herdr-task"


class PublicTaskCliTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="collie-vendor-cli-")
        self.base = Path(self.temporary.name)
        self.folder = self.base / "collie"
        self.folder.mkdir()
        self.store = self.base / "tasks"
        self.settings = self.base / "settings.json"
        self.templates = self.base / "templates"
        self.artifacts = self.base / "artifacts"
        self.fake_bin = self.base / "bin"
        self.fake_bin.mkdir()
        self.fake_hc = self.fake_bin / "hc"
        self.fake_hc.write_text("""#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
if args[0] == "run":
    print(json.dumps({"address": "t-new"}))
elif args[0] == "get" and args[1] == "herdr-automations":
    print(json.dumps({"state": "live", "foreground": {"argv": ["scheduler"]}}))
elif args[0] == "get":
    print(json.dumps({"address": args[1], "state": "gone"}))
else:
    print(json.dumps({"terminals": []}))
""")
        self.fake_hc.chmod(0o755)
        self.environment = os.environ.copy()
        self.environment.update({
            "COLLIE_TASK_STORE": str(self.store),
            "COLLIE_TASK_SETTINGS": str(self.settings),
            "COLLIE_TASK_TEMPLATES": str(self.templates),
            "COLLIE_ARTIFACTS_HOME": str(self.artifacts),
            "HERDR_TASK_STORE": str(self.base / "legacy-tasks"),
            "HERDR_TASK_SETTINGS": str(self.base / "legacy-settings.json"),
            "HERDR_TASK_TEMPLATES": str(self.base / "legacy-templates"),
            "PATH": f"{self.fake_bin}:/usr/bin:/bin",
            "PYTHONDONTWRITEBYTECODE": "1",
        })

    def tearDown(self):
        self.temporary.cleanup()

    def run_cli(self, *args, expected=0, environment=None):
        result = subprocess.run(
            [sys.executable, str(CLI), *map(str, args)],
            text=True, capture_output=True, env=environment or self.environment, timeout=20, check=False,
        )
        self.assertEqual(result.returncode, expected, msg=f"stdout:\n{result.stdout}\nstderr:\n{result.stderr}")
        return result

    def json_cli(self, *args, expected=0):
        result = self.run_cli(*args, "--json", expected=expected)
        return json.loads(result.stdout)

    def configure_coll_42(self):
        self.json_cli("config", "--folder", self.folder, "--prefix", "COLL")
        paths = list(self.store.glob("*.json"))
        if not paths:
            self.add("Initialize the real store")
            paths = list(self.store.glob("*.json"))
        path = paths[0]
        data = json.loads(path.read_text())
        data["tasks"] = []
        data["next"] = 42
        path.write_text(json.dumps(data))
        return path

    def add(self, title="Prove the task lifecycle"):
        return self.json_cli("add", title, "--folder", self.folder, "--space", "alpha", "--here")

    def publish_proofs(self, store_path, *proofs):
        self.artifacts.mkdir(exist_ok=True)
        (self.artifacts / store_path.name).write_text(json.dumps({
            "folder": str(self.folder),
            "artifacts": [
                {"id": "unbound", "title": "Unbound · Proof", "task": None, "files": ["recipe.json"], "at": 9999999999999},
                *proofs,
            ],
        }))

    def test_real_store_lifecycle_drop_rework_and_required_proof(self):
        store_path = self.configure_coll_42()
        added = self.add()
        self.assertEqual((added["id"], added["ref"], added["state"]), (42, "COLL-42", "todo"))
        self.json_cli("accept", "COLL-42", "--folder", self.folder, expected=1)
        started = self.json_cli("start", "COLL-42", "--folder", self.folder, "--space", "alpha", "--now")
        self.assertEqual((started["id"], started["ref"], started["state"]), (42, "COLL-42", "running"))
        status = self.json_cli("status", "COLL-42", "Building the proof", "--folder", self.folder, "--done", 40, "--left", "5m")
        self.assertEqual(status["report"]["done"], 40)
        shown = self.json_cli("show", "COLL-42", "--folder", self.folder)
        self.assertEqual((shown["ref"], shown["state"]), ("COLL-42", "running"))
        listed = self.json_cli("list", "--folder", self.folder, "--slim")
        self.assertEqual(listed["tasks"][0]["ref"], "COLL-42")
        self.assertEqual((listed["tasks"][0]["status"], listed["tasks"][0]["needs"]), ("needs", "stopped"))
        self.json_cli("accept", "COLL-42", "--folder", self.folder, expected=1)
        self.json_cli("ready", "COLL-42", "--folder", self.folder, "--summary", "Done", expected=1)
        self.json_cli("ready", "COLL-42", "--folder", self.folder, "--summary", "Done", "--details", "- Checked", expected=1)

        self.publish_proofs(store_path, {
            "id": "proof-42", "title": "COLL-42: lifecycle · Proof", "task": "COLL-42", "files": ["recipe.json"], "at": 1,
        })
        ready = self.json_cli("ready", "COLL-42", "--folder", self.folder, "--summary", "Done", "--details", "- Checked")
        self.assertEqual((ready["state"], ready["proof"]["id"]), ("ready", "proof-42"))

        rework = self.json_cli("start", "COLL-42", "--folder", self.folder, "--space", "alpha", "--now")
        self.assertEqual((rework["id"], rework["ref"], rework["state"], rework["proof"]), (42, "COLL-42", "running", None))
        self.publish_proofs(store_path, {
            "id": "proof-rework", "title": "COLL-42: rework · Proof", "task": "COLL-42", "files": ["recipe.json"], "at": 1,
        })
        self.json_cli("ready", "COLL-42", "--folder", self.folder, "--summary", "Reworked", "--details", "- Rechecked", "--proof", "proof-rework")
        accepted = self.json_cli("accept", "COLL-42", "--folder", self.folder, "--done-by", "human")
        self.assertEqual((accepted["state"], accepted["done_by"], accepted["ref"]), ("done", "human", "COLL-42"))
        self.assertIsInstance(accepted["done_at"], int)
        self.json_cli("accept", "COLL-42", "--folder", self.folder, expected=1)

        dropped = self.add("Drop this task")
        dropped = self.json_cli("done", dropped["ref"], "--folder", self.folder, "--done-by", "coordinator")
        self.assertEqual((dropped["state"], dropped["done_by"]), ("done", "coordinator"))
        self.assertIsInstance(dropped["done_at"], int)
        for field in ("stage", "seats", "gate_results", "fix_requested", "handed_at", "attention_at", "reviewers", "review", "merge", "verify"):
            self.assertNotIn(field, accepted)

    def test_start_recovers_stopped_running_task_without_resume_command(self):
        self.configure_coll_42()
        added = self.add()
        started = self.json_cli("start", added["ref"], "--folder", self.folder, "--space", "alpha", "--now")
        store_path = next(self.store.glob("*.json"))
        for _ in range(100):
            data = json.loads(store_path.read_text())
            if data["tasks"][0]["agents"][0].get("ended"):
                break
            time.sleep(0.01)
        self.assertIsNotNone(data["tasks"][0]["agents"][0].get("ended"))
        data["tasks"][0]["agents"][0]["session"] = "session-42"
        store_path.write_text(json.dumps(data))
        recovered = self.json_cli("start", "COLL-42", "--folder", self.folder, "--space", "alpha", "--now")
        self.assertEqual((recovered["id"], recovered["ref"], recovered["state"]), (42, "COLL-42", "running"))
        self.assertTrue(recovered["resumed"])
        self.assertEqual(started["ref"], recovered["ref"])
        self.run_cli("resume", "COLL-42", "--folder", self.folder, expected=2)
        self.run_cli("plan", "COLL-42", "--folder", self.folder, "--plan", "{}", expected=2)
        self.run_cli("add", "No hidden plan", "--folder", self.folder, "--plan", "{}", expected=2)

    def test_failed_resume_falls_back_to_a_fresh_terminal(self):
        self.configure_coll_42()
        added = self.add()
        started = self.json_cli("start", added["ref"], "--folder", self.folder, "--space", "alpha", "--now")
        store_path = next(self.store.glob("*.json"))
        data = json.loads(store_path.read_text())
        data["tasks"][0]["agents"] = [{
            **data["tasks"][0]["agents"][0], "agent": "codex", "argv": ["codex"],
            "session": "missing-session", "log": "/sessions/old.jsonl", "ended": 1,
        }]
        store_path.write_text(json.dumps(data))
        self.fake_hc.write_text("""#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
if args[0] == "run":
    counter = os.environ["FAKE_HC_COUNTER"]
    try:
        with open(counter) as f:
            number = int(f.read()) + 1
    except OSError:
        number = 1
    with open(counter, "w") as f:
        f.write(str(number))
    print(json.dumps({"address": f"t-{number}"}))
elif args[0] == "get" and args[1] == "t-1":
    print(json.dumps({"state": "live", "foreground": {"name": "fish", "pid": 4242}, "status": {"state": "working"}, "labels": {}}))
elif args[0] == "get":
    print(json.dumps({"state": "gone"}))
else:
    print(json.dumps({"terminals": []}))
""")
        self.fake_hc.chmod(0o755)
        self.environment["FAKE_HC_COUNTER"] = str(self.base / "hc-counter")
        store_data = json.loads(store_path.read_text())
        store_data["tasks"][0]["agents"][0]["at"] = int(time.time() * 1000)
        store_path.write_text(json.dumps(store_data))
        recovered = self.json_cli("start", added["ref"], "--folder", self.folder, "--space", "alpha", "--now")
        self.assertTrue(recovered["resumed"])
        for _ in range(160):
            data = json.loads(store_path.read_text())
            if any(a.get("resume_failed") for a in data["tasks"][0]["agents"]):
                break
            time.sleep(0.05)
        agents = data["tasks"][0]["agents"]
        self.assertEqual(len(agents), 3)
        self.assertTrue(agents[1]["resume_failed"])
        self.assertNotIn("resume", agents[2])

    def test_legacy_environment_aliases_do_not_select_state_or_templates(self):
        home = self.base / "isolated-home"
        legacy_store = self.base / "only-legacy-store"
        legacy_settings = self.base / "only-legacy-settings.json"
        legacy_templates = self.base / "only-legacy-templates"
        legacy_settings.write_text(json.dumps({"everywhere": {"tasks": {"max_running": 1}}}))
        (home / ".herdr/instructions").mkdir(parents=True)
        (home / ".herdr/instructions/worker.md").write_text("LEGACY ROLE\n")
        (home / ".config/herdr-core/templates/roles").mkdir(parents=True)
        environment = os.environ.copy()
        environment.update({
            "HOME": str(home), "HERDR_TASK_STORE": str(legacy_store),
            "HERDR_TASK_SETTINGS": str(legacy_settings), "HERDR_TASK_TEMPLATES": str(legacy_templates),
            "PATH": f"{self.fake_bin}:/usr/bin:/bin", "PYTHONDONTWRITEBYTECODE": "1",
        })
        for name in ("COLLIE_TASK_STORE", "COLLIE_TASK_SETTINGS", "COLLIE_TASK_TEMPLATES"):
            environment.pop(name, None)
        result = self.run_cli("where", "--folder", self.folder, "--json", environment=environment)
        where = json.loads(result.stdout)
        self.assertTrue(where["store"].startswith(str(home / ".local/share/collie/tasks")))
        self.assertFalse(legacy_store.exists())
        config = self.run_cli("config", "--folder", self.folder, "--json", environment=environment)
        self.assertEqual(json.loads(config.stdout)["max_running"], 10)
        code = "from herdr_task.templates import instructions; print(instructions('worker'))"
        generated = subprocess.run(
            [sys.executable, "-c", code], text=True, capture_output=True, check=False,
            env={**environment, "PYTHONPATH": str(VENDOR)}, timeout=20,
        )
        self.assertEqual(generated.returncode, 0, generated.stderr)
        self.assertNotIn("LEGACY ROLE", generated.stdout)
        current = home / ".config/herdr-core/templates/roles/worker.md"
        self.assertTrue(current.is_file())
        custom = current.read_text().replace("You work on one Herdr task.", "My custom worker.")
        current.write_text(custom)
        again = subprocess.run(
            [sys.executable, "-c", code], text=True, capture_output=True, check=False,
            env={**environment, "PYTHONPATH": str(VENDOR)}, timeout=20,
        )
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertEqual(current.read_text(), custom)

    def test_task_store_flag_gives_the_adapter_its_resolved_settings(self):
        self.configure_coll_42()
        self.settings.write_text(json.dumps({"everywhere": {"tasks": {"max_running": 2}}}))
        given = self.run_cli("--task-store", json.dumps({"max_running": 3, "base": "release"}),
                             "config", "--folder", self.folder, "--json")
        self.assertEqual(json.loads(given.stdout)["max_running"], 3)
        # Without the flag it uses its own default, not what the file says.
        plain = self.run_cli("config", "--folder", self.folder, "--json")
        self.assertEqual(json.loads(plain.stdout)["max_running"], 10)

    def test_public_edit_round_trips_through_the_service(self):
        self.configure_coll_42()
        added = self.add()
        loader = importlib.machinery.SourceFileLoader("collie_public_test", str(PUBLIC_CLI))
        spec = importlib.util.spec_from_loader(loader.name, loader)
        public = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(public)

        def forward(root, route, payload, state_dir):
            self.assertEqual(route, "/task")
            result = self.run_cli(*payload["argv"], "--json")
            return json.loads(result.stdout)

        with mock.patch.object(public, "_service_post", side_effect=forward):
            result = public.task_command(SimpleNamespace(
                root=self.base, state_dir=None,
                rest=["edit", added["ref"], "--prompt", "Updated brief", "--folder", str(self.folder)],
            ))
        self.assertEqual(result, 0)
        shown = self.json_cli("show", added["ref"], "--folder", self.folder)
        self.assertEqual(shown["prompt"], "Updated brief")


class VendorInternalsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temporary = tempfile.TemporaryDirectory(prefix="collie-vendor-internals-")
        cls.base = Path(cls.temporary.name)
        cls.environment = mock.patch.dict(os.environ, {
            "COLLIE_TASK_STORE": str(cls.base / "tasks"),
            "COLLIE_TASK_SETTINGS": str(cls.base / "settings.json"),
            "COLLIE_TASK_TEMPLATES": str(cls.base / "templates"),
            "COLLIE_ARTIFACTS_HOME": str(cls.base / "artifacts"),
        })
        cls.environment.start()
        # Another class in this process imports the vendored package without isolation, and the
        # store root is bound at import time (herdr_task.base.STORE). Drop those modules so this
        # class imports them under its own paths: otherwise every store and lock file it writes
        # lands in the person's real ~/.local/share/collie/tasks and stays there.
        for name in [m for m in list(sys.modules) if m == "herdr_task" or m.startswith("herdr_task.")]:
            del sys.modules[name]
        sys.path.insert(0, str(VENDOR))
        cls.base_module = importlib.import_module("herdr_task.base")
        cls.store = importlib.import_module("herdr_task.store")
        cls.tick = importlib.import_module("herdr_task.tick")
        cls.revive = importlib.import_module("herdr_task.revive")
        cls.agents = importlib.import_module("herdr_task.agents")
        cls.settings = importlib.import_module("herdr_task.settings")
        cls.assistant_settings = importlib.import_module("herdr_task.assistant_settings")
        cls.templates = importlib.import_module("herdr_task.templates")
        cls.launch = importlib.import_module("herdr_task.launch")
        cls.cli = importlib.import_module("herdr_task.cli")
        cls.machines = importlib.import_module("herdr_task.machines")
        cls.commands = importlib.import_module("herdr_task.commands")
        cls.automations = importlib.import_module("herdr_task.automations")
        # Isolation is not a hope: fail loudly rather than write into the real store.
        if str(cls.base_module.STORE) != str(cls.base / "tasks"):
            raise AssertionError(f"the vendored store is not isolated: {cls.base_module.STORE}")
        if not str(cls.settings.TASK_STORE_FILE).startswith(str(cls.base / "tasks")):
            raise AssertionError(f"the task-store file is not isolated: {cls.settings.TASK_STORE_FILE}")

    @classmethod
    def tearDownClass(cls):
        cls.environment.stop()
        cls.temporary.cleanup()

    def make_store(self, name, max_running=2):
        folder = self.base / name
        folder.mkdir()
        # Task-store settings are resolved by CollieService and handed to the adapter; the file
        # still holds a value to prove the adapter no longer reads it for these keys.
        Path(self.settings.SETTINGS).write_text(json.dumps({"everywhere": {"tasks": {"max_running": max_running}}}))
        self.settings.set_task_store({"max_running": max_running})
        s = self.store.Store(self.store.locate(str(folder)))
        with s:
            s.data["prefix"] = "COLL"
            s.data["next"] = 42
            s.dirty = True
        return folder

    def worktree_repo(self, name, branch):
        repo = self.base / name
        repo.mkdir()
        subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
        subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=repo, check=True)
        subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
        (repo / "README.md").write_text("test\n")
        subprocess.run(["git", "add", "README.md"], cwd=repo, check=True)
        subprocess.run(["git", "commit", "-qm", "init"], cwd=repo, check=True)
        worktree = self.base / f"{name}-{branch}"
        subprocess.run(["git", "worktree", "add", "-q", "-b", branch, str(worktree)], cwd=repo, check=True)
        return repo, worktree

    def test_done_removes_clean_worktree(self):
        repo, worktree = self.worktree_repo("complete-clean", "clean")
        store = SimpleNamespace(loc={"folder": str(repo)}, dirty=False, key=lambda task: "coll#42")
        task = {"id": 42, "state": "ready", "worktree": str(worktree), "progress": {}}
        with mock.patch.object(self.commands, "live_helpers", return_value=[]), \
             mock.patch.object(self.commands, "live_agents", return_value=[]):
            self.commands.complete(store, task, "human")
        self.assertEqual(task["state"], "done")
        self.assertFalse(worktree.exists())

    def test_done_preserves_dirty_worktree_and_ready_state(self):
        repo, worktree = self.worktree_repo("complete-dirty", "dirty")
        (worktree / "untracked.txt").write_text("keep\n")
        store = SimpleNamespace(loc={"folder": str(repo)}, dirty=False)
        task = {"state": "ready", "worktree": str(worktree), "progress": {}}
        with self.assertRaises(self.base_module.Fail):
            self.commands.complete(store, task, "human")
        self.assertEqual(task["state"], "ready")
        self.assertTrue(worktree.exists())

    def test_agent_running_survives_shell_wrappers_and_detail_merges_list_metadata(self):
        working = {"address": "t1", "agent": "codex", "status": {"state": "working"}, "foreground": {"name": "fish"}}
        self.assertTrue(self.agents.agent_running(working))
        with mock.patch.object(self.agents, "run", return_value=SimpleNamespace(returncode=1, stdout="")):
            self.assertFalse(self.agents.agent_running({**working, "foreground": {"name": "fish", "pid": 42}}))
        with mock.patch.object(self.agents, "run", return_value=SimpleNamespace(returncode=0, stdout="43\n")):
            self.assertTrue(self.agents.agent_running({**working, "foreground": {"name": "fish", "pid": 42}}))
        self.assertFalse(self.agents.agent_running({**working, "status": {"state": "done"}}))
        self.assertTrue(self.agents.agent_running({**working, "status": {"state": "done"}, "foreground": {"name": "codex"}}))
        with mock.patch.object(self.agents, "hc_json", return_value={"foreground": {"name": "fish"}, "labels": {"herdr.task": "coll#42"}}):
            merged = self.agents.detail(working)
        self.assertEqual(merged["agent"], "codex")
        self.assertEqual(merged["status"], {"state": "working"})
        self.assertEqual(merged["labels"], {"herdr.task": "coll#42"})

    def test_start_retires_inactive_driver_terminals_after_successful_takeover(self):
        task = {"id": 42, "ref": "COLL-42", "state": "ready", "mode": "here", "agents": []}
        store = mock.MagicMock()
        store.find.return_value = task
        store.key.return_value = "coll#42"
        store.ref.return_value = "COLL-42"
        context = mock.MagicMock()
        context.__enter__.return_value = store
        context.__exit__.return_value = False
        args = SimpleNamespace(id="COLL-42", here=False, worktree=False, branch=None, space="alpha", agent=None,
                               argv=None, parent=None, now=True)
        old = {"address": "old", "agent": "codex", "status": {"state": "done"}, "foreground": {"name": "fish"}}
        with mock.patch.object(self.commands, "open_store", return_value=context), \
             mock.patch.object(self.commands, "live_agents", return_value=[old]), \
             mock.patch.object(self.commands, "scheduled_at", return_value=None), \
             mock.patch.object(self.commands, "set_branch"), \
             mock.patch.object(self.commands, "back_to_work"), \
             mock.patch.object(self.commands, "start_again", return_value=({"address": "new", "parent": "p"}, False)), \
             mock.patch.object(self.commands, "view", return_value={"id": 42, "ref": "COLL-42", "state": "running"}), \
             mock.patch.object(self.commands, "folder_desc", return_value="/repo"), \
             mock.patch.object(self.commands, "ensure_scheduler"), \
             mock.patch.object(self.commands, "say"), \
             mock.patch.object(self.commands, "run") as run:
            self.commands.cmd_start(args)
        run.assert_called_once_with(["hc", "kill", "old"])

    def test_agent_and_tab_names_use_public_driver_role(self):
        store = SimpleNamespace(ref=lambda task: task["ref"])
        task = {"ref": "COLL-42", "title": "A title that is not part of the terminal name"}
        with mock.patch.object(self.launch, "hc_json", return_value={"state": "gone"}):
            self.assertEqual(self.launch.agent_name(store, task), "driver-coll-42")
            self.assertEqual(self.launch.agent_name(store, task, "review"), "driver-coll-42-review")
        self.assertEqual(self.launch.tab_title(store, task), "Driver@COLL-42 A title that is not part of the terminal name")

    def test_release_closes_roles_and_driver_without_changing_task_state(self):
        task = {"state": "ready", "agents": [{"address": "driver"}]}
        with mock.patch.object(self.commands, "live_helpers", return_value=[{"address": "role"}]), \
             mock.patch.object(self.commands, "live_agents", return_value=[{"address": "driver"}]), \
             mock.patch.object(self.commands, "run") as run:
            released = self.commands.release_agents(mock.MagicMock(), task)
        self.assertEqual(released, ["role", "driver"])
        self.assertEqual(task["state"], "ready")
        self.assertEqual(run.call_args_list, [mock.call(["hc", "kill", "role"]), mock.call(["hc", "kill", "driver"])])

    def test_failed_resume_launches_fresh_agent_with_old_log(self):
        folder = self.make_store("resume-fallback")
        with self.store.Store(self.store.locate(str(folder))) as s:
            task = s.new("Recover a failed resume")
            task.update(state="running", space="alpha", agents=[{
                "address": "old", "agent": "codex", "argv": ["codex"], "session": "lost",
                "log": "/sessions/old.jsonl", "at": 1, "resume_failed": True,
            }])
            s.dirty = True
            calls = []

            def fake_launch(store, current, argv, space, message=None, parent=None, resume=None):
                calls.append({"message": message, "resume": resume})
                agent = {"address": "fresh", "agent": "codex", "argv": argv, "at": self.base_module.now()}
                current["agents"].append(agent)
                return agent

            with mock.patch.object(self.commands, "parent_for", return_value=None), \
                    mock.patch.object(self.commands, "launch", side_effect=fake_launch):
                agent, resumed = self.commands.start_again(s, task, "alpha")
        self.assertFalse(resumed)
        self.assertEqual(agent["address"], "fresh")
        self.assertIsNone(calls[0]["resume"])
        self.assertIn("/sessions/old.jsonl", calls[0]["message"])

    def test_launch_failure_is_attention_not_working(self):
        folder = self.make_store("launch-needs")
        with self.store.Store(self.store.locate(str(folder))) as s:
            task = s.new("Failed launch")
            task.update(state="running", space="alpha", agents=[])
            s.dirty = True
            with mock.patch.object(self.commands, "parent_for", return_value=None), \
                    mock.patch.object(self.commands, "launch", side_effect=self.base_module.Fail("hc run failed")):
                with self.assertRaises(self.base_module.Fail):
                    self.commands.start_again(s, task, "alpha")
        status, needs, why = self.agents.task_status(task, [])
        self.assertEqual((status, needs), ("needs", "attention"))
        self.assertIn("Agent launch failed", why)

    def test_first_launch_failure_is_attention_not_working(self):
        folder = self.make_store("first-launch-needs")
        with self.store.Store(self.store.locate(str(folder))) as s:
            task = s.new("Failed first launch")
            s.dirty = True
            with mock.patch.object(self.commands, "parent_for", return_value=None), \
                    mock.patch.object(self.commands, "brief", return_value=""), \
                    mock.patch.object(self.commands, "launch", side_effect=self.base_module.Fail("hc run failed")):
                with self.assertRaises(self.base_module.Fail):
                    self.commands.begin(s, task, ["codex"], "alpha")
        status, needs, why = self.agents.task_status(task, [])
        self.assertEqual((status, needs), ("needs", "attention"))
        self.assertIn("Agent launch failed", why)

    def test_tracker_retries_a_dead_resume_and_keeps_the_old_log(self):
        folder = self.make_store("tracker-fallback")
        with self.store.Store(self.store.locate(str(folder))) as s:
            task = s.new("Track a resume")
            task["id"] = 420
            task.update(state="running", space="alpha", agents=[{
                "address": "resume", "agent": "codex", "argv": ["codex"], "session": "lost",
                "log": "/sessions/old.jsonl", "at": self.base_module.now(), "resume": True,
            }])
            s.dirty = True
        terminal = {"state": "live", "status": {"state": "idle"}, "foreground": {"name": "fish"}, "labels": {}}
        args = SimpleNamespace(folder=str(folder), id=420, address="resume")
        clock = iter(range(100, 120))
        with mock.patch.object(self.automations, "hc_json", return_value=terminal), \
                mock.patch.object(self.automations.time, "time", side_effect=lambda: next(clock)), \
                mock.patch.object(self.automations.subprocess, "run") as run, \
                mock.patch.object(self.commands, "start_again", return_value=({"address": "fresh"}, False)) as start, \
                mock.patch.object(self.commands, "parent_for", return_value=None):
            self.automations.cmd_track(args)
        self.assertEqual(start.call_args.args[2], "alpha")
        self.assertIn(mock.call(["hc", "label", "resume", "herdr.recovery=pending"],
                                cwd=None, stdout=-1, stderr=-1, universal_newlines=True), run.call_args_list)
        self.assertIn(mock.call(["hc", "kill", "resume"], capture_output=True), run.call_args_list)

    def test_tracker_does_not_retry_a_successfully_resumed_session(self):
        folder = self.make_store("tracker-resumed")
        with self.store.Store(self.store.locate(str(folder))) as s:
            task = s.new("A resumed session")
            task.update(state="running", space="alpha", agents=[{
                "address": "resume", "agent": "codex", "argv": ["codex"], "session": "current",
                "at": self.base_module.now(), "resume": True,
            }])
            s.dirty = True
        terminal = {"state": "live", "status": {"state": "working"}, "foreground": {"name": "codex", "pid": 42},
                    "labels": {"herdr.recovery": "pending"}}
        args = SimpleNamespace(folder=str(folder), id=42, address="resume")
        with mock.patch.object(self.automations, "hc_json", side_effect=[terminal, None]), \
                mock.patch.object(self.automations, "session_of", return_value=("current", "/sessions/current.jsonl")), \
                mock.patch.object(self.commands, "launch") as launch, \
                mock.patch.object(self.automations.time, "sleep") as sleep:
            self.automations.cmd_track(args)
        launch.assert_not_called()
        sleep.assert_called_once_with(5)

    def test_tracker_does_not_call_a_started_agent_a_failed_launch(self):
        folder = self.make_store("tracker-started")
        with self.store.Store(self.store.locate(str(folder))) as s:
            task = s.new("Started without a session")
            task.update(state="running", space="alpha", agents=[{
                "address": "started", "agent": "codex", "argv": ["codex"], "at": 1,
            }])
            s.dirty = True
        terminals = [
            {"state": "live", "status": {"state": "working"}, "foreground": {"name": "codex", "pid": 42}, "labels": {}},
            {"state": "live", "status": {"state": "idle"}, "foreground": {"name": "fish", "pid": 43}, "labels": {}},
            None,
        ]
        args = SimpleNamespace(folder=str(folder), id=42, address="started")
        with mock.patch.object(self.automations, "hc_json", side_effect=terminals), \
                mock.patch.object(self.automations, "session_of", return_value=(None, None)), \
                mock.patch.object(self.automations, "agent_running", side_effect=[True, False]), \
                mock.patch.object(self.automations.time, "time", side_effect=[100, 101, 102]), \
                mock.patch.object(self.automations.time, "sleep"):
            self.automations.cmd_track(args)
        with self.store.Store(self.store.locate(str(folder))) as s:
            task = s.find(42)
            self.assertNotIn("attention", task)

    def test_revive_handoff_understands_role_names_and_uses_public_cli(self):
        terminal = {"name": "driver-coll-42", "labels": {"herdr.task": "coll#42"}}
        self.assertEqual(self.revive.task_ref(terminal), "COLL-42")
        message = self.revive.lost_message("COLL-42")
        self.assertIn("collie task show COLL-42", message)
        self.assertNotIn("collie-task", message)

    def test_tick_starts_only_due_runnable_tasks_and_never_reworks_ready(self):
        folder = self.make_store("tick", max_running=2)

        def fake_begin(s, task, argv, space, parent=None):
            task["state"] = "running"
            task["started_at"] = self.base_module.now()
            task["agents"].append({"address": "t-due", "at": self.base_module.now()})
            s.dirty = True
            return {"address": "t-due"}

        with self.store.Store(self.store.locate(str(folder))) as s:
            blocker = s.new("Running dependency")
            blocker.update(state="running", agents=[{"address": "t-block", "at": self.base_module.now()}])
            due = s.new("Due task")
            due.update(scheduled_for=self.base_module.now() - 1, queue={"space": "alpha", "argv": ["claude"]})
            dependent = s.new("Dependent task")
            dependent.update(queued_at=self.base_module.now(), depends_on=["COLL-42"], queue={"space": "alpha", "argv": ["claude"]})
            capacity = s.new("Capacity task")
            capacity.update(queued_at=self.base_module.now(), queue={"space": "alpha", "argv": ["claude"]})
            ready = s.new("Ready stays ready")
            ready.update(state="ready", ready_at=self.base_module.now(), ready_turns={"t-ready": 0})
            s.dirty = True
            report = {"started": []}
            with mock.patch.object(self.tick, "begin", side_effect=fake_begin), mock.patch.object(self.tick, "machine_hold", return_value=None):
                self.tick.tick_store(s, report)
            states = {s.ref(t): t["state"] for t in s.data["tasks"]}
        self.assertEqual([row["ref"] for row in report["started"]], ["COLL-43"])
        self.assertEqual(states, {"COLL-42": "running", "COLL-43": "running", "COLL-44": "todo", "COLL-45": "todo", "COLL-46": "ready"})
        self.assertNotIn("working_again", report)
        self.assertFalse(any(t["state"] == "done" for t in s.data["tasks"]))

    def test_revive_uses_herdr_resume_label_without_legacy_reviewer_field(self):
        folder = self.make_store("revive")
        with self.store.Store(self.store.locate(str(folder))) as s:
            task = s.new("Recover helper")
            task.update(state="running", agents=[{"address": "t-driver", "argv": ["claude"], "at": 1}])
            key = s.key(task)
            s.dirty = True
        log = self.base / "helper-session.jsonl"
        log.write_text("{}\n")
        record = {"kind": "claude", "session": "helper-session", "log": str(log), "argv": ["claude"], "cwd": str(folder), "working": True, "shell": True}
        terminal = {
            "address": "t-reviewer", "state": "live", "argv": ["bash"], "foreground": {"name": "bash"}, "pid": 88, "cwd": str(folder),
            "labels": {"herdr.task": key, "herdr.role": "reviewer", self.revive.LABEL: json.dumps(record)},
        }
        def hc_json(*args):
            if args == ("ls",):
                return {"terminals": [{"address": "t-reviewer", "state": "live"}]}
            if args == ("get", "t-reviewer"):
                return terminal
            return None
        calls = []
        def run(args, **kwargs):
            calls.append(args)
            return subprocess.CompletedProcess(args, 0, stdout="", stderr="")
        report = {}
        with mock.patch.object(self.revive, "hc_json", side_effect=hc_json), mock.patch.object(self.revive, "run", side_effect=run):
            self.revive.revive_pass(report)
        self.assertEqual(report["revived"], [{"terminal": "t-reviewer", "how": "resume", "session": "helper-session"}])
        sent = next(call for call in calls if call[:2] == ["hc", "send"])
        self.assertIn("--resume helper-session", sent[-1])

    def test_legacy_timestamps_do_not_make_ready_task_working(self):
        task = {
            "state": "ready", "ready_at": self.base_module.now(), "ready_turns": {}, "attention": "legacy",
            "attention_at": self.base_module.now(), "handed_at": self.base_module.now(), "fix_requested": True,
        }
        live = [{"address": "t-old", "status": "idle", "turn": 0, "labels": {}}]
        status, _, _ = self.agents.task_status(task, live)
        self.assertNotEqual(status, "working")

    def test_legacy_execution_settings_have_no_task_or_assistant_projection(self):
        folder = self.make_store("settings")
        raw = {
            "everywhere": {
                "tasks": {"merge": "auto", "review_rounds": 4, "must_fix": "minor", "proof": False, "verify": True, "max_running": 2},
                "reviewer": {"agent": "codex"},
            },
        }
        Path(self.settings.SETTINGS).write_text(json.dumps(raw))
        with self.store.Store(self.store.locate(str(folder))) as s:
            cfg = self.settings.settings_for(s)
            task = s.new("Current settings")
            rows = self.settings.task_settings(s, task)
        # The adapter resolves no task-store key of its own: settings.json's tasks section is
        # never read here, so review_rounds has no reader even if a stale file still holds one.
        self.assertEqual(cfg["tasks"], {})
        for field in ("merge", "review_rounds", "must_fix", "proof", "verify"):
            self.assertNotIn(field, cfg["tasks"])
        self.assertNotIn("reviewer", cfg)
        self.assertEqual([row["label"] for row in rows], ["Agent", "Proof"])
        assistant = self.assistant_settings.rows(None, d=raw, auto=(False, "", ""))
        self.assertFalse({"review", "merge", "proof"}.intersection(row["key"] for row in assistant))

    def test_assistant_settings_block_does_not_fork_task_store_resolution(self):
        raw = {
            "everywhere": {"tasks": {"max_running": 2, "base": "main", "start_notes": "read the brief"}},
            "spaces": {"alpha": {"tasks": {"max_running": 9}}},
        }
        rows = self.assistant_settings.rows("alpha", d=raw, auto=(False, "", ""))
        keys = [row["key"] for row in rows]
        # Task-store keys are resolved once, by the service, and handed to the adapter; this block
        # must not read or restate them.
        for key in ("base", "start_notes", "max_running", "notes"):
            self.assertNotIn(key, keys)
        self.assertIn("reactions", keys)

    def test_task_store_settings_come_from_the_service_not_the_file(self):
        folder = self.make_store("task-store")
        # The file says one thing for a space on this folder; the service says another. The
        # adapter must work from what it was passed.
        Path(self.settings.SETTINGS).write_text(json.dumps({
            "everywhere": {"tasks": {"max_running": 2, "base": "from-file"}},
            "spaces": {"alpha": {"folder": str(folder), "tasks": {"max_running": 9}}},
        }))
        self.settings.set_task_store({"max_running": 4, "base": "release"})
        with self.store.Store(self.store.locate(str(folder))) as s:
            self.assertEqual(s.max_running(), 4)
            self.assertEqual(self.settings.space_base(s, "alpha"), "release")
            task = s.new("Uses the passed settings")
            # Branch names are not a setting: the task's own --branch, else the built-in pattern.
            self.assertEqual(self.launch.branch_for(s, task), "task/42-uses-the-passed-settings")
        # With nothing passed it falls back to its own defaults, never to the file.
        self.settings.set_task_store(None)
        with self.store.Store(self.store.locate(str(folder))) as s:
            self.assertEqual(s.max_running(), self.base_module.MAX_RUNNING)
            self.assertEqual(self.settings.space_base(s, "alpha"), "")

    def test_the_task_store_has_exactly_four_keys(self):
        self.assertEqual(self.settings.TASK_STORE_KEYS, ("max_running", "base", "start_notes", "finish_notes"))
        self.assertEqual(self.settings.DEFAULTS["tasks"], {
            "max_running": self.base_module.MAX_RUNNING, "base": "", "start_notes": "", "finish_notes": "",
        })
        # Nothing else survives, whatever the service (or a stale caller) hands over.
        self.settings.set_task_store({
            "max_running": 3, "base": "release", "start_notes": "read the brief", "finish_notes": "say what changed",
            "worktrees": False, "branch": "task/{n}", "archive_after": 1,
        })
        self.assertEqual(self.settings.task_store(), {
            "max_running": 3, "base": "release", "start_notes": "read the brief", "finish_notes": "say what changed",
        })
        self.settings.set_task_store(None)
        self.assertEqual(self.settings.task_store(), self.settings.DEFAULTS["tasks"])

    def test_task_store_has_no_project_layer(self):
        folder = self.make_store("task-store-layers")
        self.settings.set_task_store({
            "everywhere": {"max_running": 10, "base": "main"},
            "spaces": {"alpha": {"max_running": 2}, "alpha/web": {"max_running": 6}, "alpha/api": {"max_running": 7}},
        })
        # The layered map holds Everywhere and one entry per Space, by bare id: no "<space>/<project>".
        self.assertEqual(sorted(self.settings._task_store["spaces"]), ["alpha"])
        with self.store.Store(self.store.locate(str(folder))) as s:
            self.assertEqual(s.max_running("alpha"), 2)
            self.assertEqual(s.max_running("beta"), 10)
        # task_store takes a space and nothing else: a project argument is not one it answers to.
        with self.assertRaises(TypeError):
            self.settings.task_store("alpha", "web")
        # What the service left for the scheduler keeps no project entry either.
        self.settings.reload_task_store()
        self.assertEqual(sorted(self.settings._task_store["spaces"]), ["alpha"])
        self.settings.set_task_store(None)

    def test_worktrees_on_is_true_for_a_repo_whatever_the_settings(self):
        folder = self.make_store("worktrees-repo")
        repo = SimpleNamespace(loc={"folder": str(folder), "kind": "repo"})
        plain = SimpleNamespace(loc={"folder": str(folder), "kind": "folder"})
        self.settings.set_task_store({"worktrees": False})
        self.assertTrue(self.settings.worktrees_on(repo))
        self.settings.set_task_store({
            "everywhere": {"worktrees": False},
            "spaces": {"alpha": {"worktrees": False}, "alpha/web": {"worktrees": False}},
        })
        self.assertTrue(self.settings.worktrees_on(repo))
        # Only a folder without git works in the folder itself.
        self.assertFalse(self.settings.worktrees_on(plain))
        self.settings.set_task_store(None)

    def test_a_configured_base_that_is_not_here_never_fails_a_spawn(self):
        repo, _ = self.worktree_repo("base-missing", "side")
        self.settings.set_task_store({"base": "release"})
        worktrees = self.base / "worktrees"
        with mock.patch.object(self.launch, "WORKTREES", str(worktrees)):
            with self.store.Store(self.store.locate(str(repo))) as s:
                task = s.new("Starts anyway", mode="worktree")
                task["space"] = "alpha"
                s.dirty = True
                # The configured base is not in this folder: no refusal, and the task says which one.
                self.commands.set_base(s, task, None, "alpha", new=True)
                self.assertEqual(task.get("base_missing"), "release")
                self.assertNotIn("base_set", task)
                with mock.patch.object(self.commands, "parent_for", return_value=None), \
                        mock.patch.object(self.commands, "brief", return_value=""), \
                        mock.patch.object(self.commands, "launch", return_value={"address": "t-new"}) as launched:
                    agent = self.commands.begin(s, task, ["claude"], "alpha")
                self.assertEqual(agent["address"], "t-new")
                launched.assert_called_once()
                self.assertEqual(task["state"], "running")
                self.assertTrue(os.path.isdir(task["worktree"]))
                # The Task JSON carries it, so the person can see why it branched from the folder.
                self.assertEqual(self.commands.view(s, task)["base_missing"], "release")
        self.settings.set_task_store(None)

    def test_the_driver_runner_comes_from_the_layered_schema_only(self):
        folder = self.make_store("driver-runner")
        # A stale root-level profile, and the layered role that replaces it.
        Path(self.settings.SETTINGS).write_text(json.dumps({
            "driver": {"agent": "claude", "model": "root-model"},
            "worker": {"agent": "claude", "model": "root-worker"},
            "spaces": {"alpha": {"roles": {"driver": {"agent": "codex", "model": "space-model"}}}},
        }))
        with self.store.Store(self.store.locate(str(folder))) as s:
            pick = self.settings.worker_pick(s, {}, "alpha")
        self.assertEqual(pick, {"agent": "codex", "model": "space-model"})
        # With no layered role at all, the adapter starts from its own default: no root profile.
        Path(self.settings.SETTINGS).write_text(json.dumps({"driver": {"agent": "claude", "model": "root-model"}}))
        with self.store.Store(self.store.locate(str(folder))) as s:
            self.assertEqual(self.settings.worker_pick(s, {}, "alpha"), {"agent": "claude"})

    def test_two_spaces_keep_their_own_task_store_settings(self):
        folder = self.make_store("spaces")
        # One process (a tick) is told every target it may touch; each is picked by exact id.
        self.settings.set_task_store({
            "everywhere": {"max_running": 10},
            "spaces": {"alpha": {"max_running": 2}, "beta": {"max_running": 6}},
        })
        with self.store.Store(self.store.locate(str(folder))) as s:
            self.assertEqual(s.max_running("alpha"), 2)
            self.assertEqual(s.max_running("beta"), 6)
            self.assertEqual(s.max_running("gamma"), 10)

    def test_a_machine_prefixed_space_still_reaches_its_space_layer(self):
        folder = self.make_store("prefixed-space")
        # The service keys the layer bare; a Task record may carry the space as a label does.
        self.settings.set_task_store({
            "everywhere": {"max_running": 10},
            "spaces": {"alpha": {"max_running": 2}},
        })
        with self.store.Store(self.store.locate(str(folder))) as s:
            self.assertEqual(s.max_running("vm/alpha"), 2)
            self.assertEqual(s.max_running("vm/beta"), 10)
        self.settings.set_task_store(None)

    def test_the_scheduler_round_picks_up_the_store_the_service_left(self):
        # cmd_scheduler is its own process with no --task-store on its line: it reads the values
        # the service wrote, each round, so a change reaches it without a restart.
        self.settings.set_task_store({
            "everywhere": {"max_running": 7},
            "spaces": {"alpha": {"max_running": 1}},
        })
        self.assertTrue(Path(self.settings.TASK_STORE_FILE).exists())
        self.settings.set_task_store(None)
        with mock.patch.object(self.automations, "store_files", return_value=[]), \
             mock.patch.object(self.automations, "read_list", return_value={}), \
             mock.patch.object(self.automations, "retry_pass"), \
             mock.patch.object(self.automations, "news_pass"), \
             mock.patch.object(self.automations, "end_done_pass"), \
             mock.patch.object(self.automations, "lost_logs_pass"), \
             mock.patch.object(self.automations, "backup_pass"), \
             mock.patch.object(self.automations, "cli_check_pass"), \
             mock.patch.object(self.automations, "machines_pass"), \
             mock.patch("herdr_task.autopilot.autopilot_pass"), \
             mock.patch("herdr_task.home.home_pass"):
            self.automations.one_pass({"started": []})
        self.assertEqual(self.settings.task_store("alpha").get("max_running"), 1)
        self.assertEqual(self.settings.task_store("beta").get("max_running"), 7)
        self.settings.set_task_store(None)

    def test_two_spaces_on_one_folder_never_borrow_each_other(self):
        folder = self.make_store("no-fallback")
        Path(self.settings.SETTINGS).write_text(json.dumps({
            "everywhere": {"tasks": {"max_running": 2}},
            "spaces": {
                "alpha": {"folder": str(folder), "tasks": {"max_running": 5}},
                "beta": {"folder": str(folder), "tasks": {"max_running": 7}},
            },
        }))
        self.settings.set_task_store(None)
        with self.store.Store(self.store.locate(str(folder))) as s:
            _, _, alpha = self.settings.settings_layers(s, "alpha")
            _, _, beta = self.settings.settings_layers(s, "beta")
            _, _, unknown = self.settings.settings_layers(s, "gamma")
        # Each space is found by its id; an id that is not in the file contributes nothing.
        self.assertEqual(alpha["tasks"]["max_running"], 5)
        self.assertEqual(beta["tasks"]["max_running"], 7)
        self.assertEqual(unknown, {})
        # ...and no task-store key is taken from any of these layers.
        with self.store.Store(self.store.locate(str(folder))) as s:
            self.assertEqual(s.max_running(), self.base_module.MAX_RUNNING)

    def test_brief_does_not_write_reviewer_and_old_role_is_not_migrated(self):
        folder = self.make_store("templates")
        templates = self.base / "current-templates"
        (templates / "roles").mkdir(parents=True)
        old = self.base / "old-instructions"
        old.mkdir()
        (old / "worker.md").write_text("OLD WORKER\n")
        reviewer = self.base / "reviewer-home/.config/collie/roles/reviewer.md"
        reviewer.parent.mkdir(parents=True)
        with mock.patch.object(self.templates, "TEMPLATES", str(templates)), \
                mock.patch.object(self.templates, "OLD_INSTRUCTIONS", str(old), create=True), \
                mock.patch.object(self.templates, "CONFIG_ROLE_FILES", {"reviewer": str(reviewer), "verifier": str(reviewer)}):
            worker = self.templates.instructions("worker")
            self.assertNotEqual(worker, "OLD WORKER")
            current = templates / "roles/worker.md"
            custom = current.read_text().replace("You work on one Herdr task.", "Custom current worker.")
            current.write_text(custom)
            self.templates.instructions("worker")
            self.assertEqual(current.read_text(), custom)
            with self.store.Store(self.store.locate(str(folder))) as s:
                task = s.new("Brief without reviewer write")
                self.launch.brief(s, task, space="alpha", argv=["claude"])
            self.assertFalse(reviewer.exists())

    def test_public_status_and_ready_are_autonomous_for_claude_and_codex(self):
        with mock.patch.object(self.launch, "own_path", return_value="/adapter/collie-task"), \
                mock.patch.object(self.launch, "secret_path", return_value=None), \
                mock.patch.object(self.launch, "browser_path", return_value=None):
            claude = self.launch.own_argv(["claude"])
            allow = json.loads(claude[claude.index("--settings") + 1])["permissions"]["allow"]
            for verb in ("status", "ready"):
                self.assertIn(f"Bash(collie task {verb}:*)", allow)
                command = f"collie task {verb} COLL-42 --json --folder /repo"
                self.assertTrue(self.launch.own_command("/adapter/collie-task", command))
                request = json.dumps({"tool_input": {"command": command}}).encode()
                output = io.StringIO()
                with mock.patch.object(self.launch.sys, "stdin", SimpleNamespace(buffer=io.BytesIO(request))), \
                        mock.patch.object(self.launch.sys, "stdout", output), \
                        mock.patch.object(self.launch, "ask_card", return_value="") as card:
                    self.launch.cmd_allow(SimpleNamespace(command="/adapter/collie-task"))
                decision = json.loads(output.getvalue())["hookSpecificOutput"]["decision"]
                self.assertEqual(decision["behavior"], "allow")
                card.assert_not_called()
            self.assertNotIn("Bash(collie task accept:*)", allow)
            self.assertFalse(self.launch.own_command("/adapter/collie-task", "collie task accept COLL-42 --json"))
            self.assertFalse(self.launch.own_command("/adapter/collie-task", "collie task status COLL-42 --json; collie task ready COLL-42 --json"))
            self.assertIn("Bash(collie secret ask:*)", allow)
            for verb in ("show", "list"):
                command = f"collie task {verb} --json --folder /repo"
                self.assertTrue(self.launch.own_command("/adapter/collie-task", command))
            self.assertTrue(self.launch.own_command("/adapter/collie-task", "collie secret run TOKEN -- git push"))
            self.assertIn("Bash(collie task status:*)", self.launch.own_rules("/adapter path/collie-task"))

    def test_driver_brief_uses_public_status_and_ready(self):
        folder = self.make_store("public-driver-commands")
        with self.store.Store(self.store.locate(str(folder))) as s:
            task = s.new("Use service commands")
            with mock.patch.object(self.launch, "instructions", return_value=""), \
                    mock.patch.object(self.launch, "browser_line", return_value=""), \
                    mock.patch("herdr_task.feedback.feedback_on", return_value=False):
                text = self.launch.brief(s, task, space="alpha", argv=["claude"])
        self.assertIn("collie task ready COLL-42 --json", text)
        self.assertIn("collie task status COLL-42 --json", text)
        self.assertNotIn("collie-task ready", text)
        self.assertNotIn("collie-task status", text)
        self.assertNotIn("collie-task ready", self.templates.WORKER_MD)
        self.assertNotIn("collie-task status", self.templates.WORKER_MD)
        self.assertNotIn("ready", self.launch.OWN)
        self.assertNotIn("status", self.launch.OWN)

    def test_remote_worker_requires_public_service_without_private_fallback(self):
        store = self.base / "remote-public"
        mark = store / ".remote/vm"
        mark.parent.mkdir(parents=True)
        mark.write_text(self.cli.hashlib.sha1(b"bundle").hexdigest())
        unavailable = subprocess.CompletedProcess([], 1, stdout="", stderr="no service socket")
        with mock.patch.object(self.cli, "STORE", str(store)), \
                mock.patch.object(self.cli, "bundle", return_value=b"bundle"), \
                mock.patch.object(self.cli, "run", return_value=unavailable) as run:
            with self.assertRaises(self.base_module.Fail) as raised:
                self.cli.remote_run("vm", ["start", "COLL-42", "--json"])
        self.assertIn("public service unavailable on vm", str(raised.exception))
        self.assertIn("collie service install", str(raised.exception))
        run.assert_called_once_with([
            "hc", "exec", "--on", "vm", "--", "sh", "-c",
            'exec "$HOME/.local/bin/collie" service status',
        ])

        available = subprocess.CompletedProcess([], 0, stdout="ok", stderr="")
        with mock.patch.object(self.cli, "STORE", str(store)), \
                mock.patch.object(self.cli, "bundle", return_value=b"bundle"), \
                mock.patch.object(self.cli, "run", return_value=available) as run:
            result = self.cli.remote_run("vm", ["start", "COLL-42", "--json"])
        self.assertEqual(result.returncode, 0)
        self.assertEqual(run.call_count, 2)
        self.assertEqual(run.call_args_list[1].args[0][-3:], ["start", "COLL-42", "--json"])

    def test_legacy_sync_hold_does_not_block_remote_install_or_machine_sync(self):
        hold = self.base / "sync-hold"
        hold.write_text("legacy installer hold\n")
        with mock.patch.object(self.base_module, "SYNC_HOLD", str(hold), create=True), \
                mock.patch.object(self.cli, "STORE", str(self.base / "remote-store")), \
                mock.patch.object(self.cli, "bundle", return_value=b"bundle"), \
                mock.patch.object(self.cli, "guard"), \
                mock.patch.object(self.cli.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, stdout=b"", stderr=b"")) as upload, \
                mock.patch.object(self.cli, "run", return_value=subprocess.CompletedProcess([], 0, stdout="ok", stderr="")):
            result = self.cli.remote_run("vm", ["list"])
            self.assertEqual(result.returncode, 0)
            self.assertEqual(upload.call_args.args[0][:4], ["hc", "file", "write", "--on"])
        with mock.patch.object(self.base_module, "SYNC_HOLD", str(hold), create=True), \
                mock.patch.object(self.machines, "manifest", return_value={"version": "v1"}), \
                mock.patch.object(self.machines, "connected_machines", return_value=[{"name": "vm", "state": "connected"}]), \
                mock.patch.object(self.machines, "sync_machine", return_value={"machine": "vm", "state": "current", "details": []}) as synced:
            result = self.machines.sync(["vm"])
            self.assertEqual(result["machines"][0]["state"], "current")
            synced.assert_called_once()


    def test_a_forwarded_line_keeps_its_task_store_for_the_other_machine(self):
        answer = subprocess.CompletedProcess([], 0, stdout="{}", stderr="")
        with mock.patch.object(self.settings, "set_task_store") as local, \
                mock.patch.object(self.cli, "remote_run", return_value=answer) as sent:
            code = self.cli.main(["--on", "vm", "list", "--json", "--task-store", '{"max_running": 3}'])
        self.assertEqual(code, 0)
        # The store belongs to the process on the other machine, not to this one.
        local.assert_not_called()
        machine, forwarded = sent.call_args.args[:2]
        self.assertEqual(machine, "vm")
        self.assertEqual(forwarded[forwarded.index("--task-store") + 1], '{"max_running": 3}')


class DriverModelSettingsTest(unittest.TestCase):
    def test_task_fast_and_perm_reach_codex_argv(self):
        sys.path.insert(0, str(VENDOR))
        try:
            from herdr_task import settings as task_settings
        finally:
            sys.path.pop(0)
        task = {"agent": "codex", "fast": True, "perm": "full"}
        with mock.patch.object(task_settings, "settings_for", return_value={}):
            argv = task_settings.worker_argv(SimpleNamespace(), task)
        self.assertIn('service_tier="fast"', argv)
        self.assertIn("--dangerously-bypass-approvals-and-sandbox", argv)

        saved = {}
        task_settings.set_task(saved, "fast", "false")
        task_settings.set_task(saved, "perm", "read-only")
        self.assertIs(saved["fast"], False)
        self.assertEqual(saved["perm"], "read-only")

class AgentIdentityTest(unittest.TestCase):
    def test_agents_from_an_older_task_incarnation_are_ignored(self):
        sys.path.insert(0, str(VENDOR))
        try:
            from herdr_task import agents
        finally:
            sys.path.pop(0)
        with mock.patch.object(agents, "hc_json", return_value={"terminals": [
            {"address": "old", "state": "live", "created_ms": 100, "labels": {}, "parent": None},
            {"address": "current", "state": "live", "created_ms": 200, "labels": {}, "parent": None},
        ]}):
            live = agents.live_agents("work#1", since=150)
        self.assertEqual([item["address"] for item in live], ["current"])

if __name__ == "__main__":
    unittest.main()
