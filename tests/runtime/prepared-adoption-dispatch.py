"""Use the pinned dispatcher with one owned disposable Windows worker."""
import json
import os
from pathlib import Path
from runpy import run_path
import subprocess
import sys


source, profile, operation, card, checkout, branch = sys.argv[1:]
profile, source = Path(profile).resolve(strict=True), Path(source).resolve(strict=True)
assert profile == Path(os.environ["HERMES_KANBAN_HOME"]) and profile.name == "profile"
loader = run_path(str(source / "praxis-hermes-triage-recovery.py"), run_name="prepared_dispatch_fixture")
assert loader["verified_owner"]()["packageRevision"] in (
    "0.23.5+praxis.owner.3", "0.23.5+praxis.owner.4", "0.23.5+praxis.owner.5", "0.23.5+praxis.owner.6", "0.23.5+praxis.owner.7",
)
from hermes_cli.kanban_db import complete_task, create_task, get_task, link_tasks, list_runs, set_model_override
from hermes_cli.kanban_db_connect import connect_closing
from hermes_cli.kanban_db_dispatch import dispatch_once

children = []

if operation == "link-parent":
    with connect_closing(db_path=profile / "kanban.db") as connection:
        parent = create_task(connection, title="Disposable prerequisite", initial_status="blocked")
        link_tasks(connection, parent, card)
        print(json.dumps({"parent": parent}))
    sys.exit(0)
if operation in {"set-override", "clear-override"}:
    with connect_closing(db_path=profile / "kanban.db") as connection:
        override = ("fixture-model", "custom") if operation == "set-override" else (None, None)
        assert set_model_override(connection, card, *override)
        print(json.dumps({"changed": True}))
    sys.exit(0)
assert operation == "dispatch"


def spawn(task, workspace, board):
    assert not children
    assert (task.id, task.assignee, workspace, task.branch_name) == (card, "default", checkout, branch)
    worker = subprocess.Popen([sys.executable, "-I", "-B", "-c", "import time; time.sleep(20)"],
                              creationflags=subprocess.CREATE_NO_WINDOW)
    children.append(worker)
    return worker.pid


try:
    with connect_closing(db_path=profile / "kanban.db") as connection:
        assert not list_runs(connection, card)
        parent = connection.execute("SELECT parent_id FROM task_links WHERE child_id=?", (card,)).fetchone()[0]
        gated = dispatch_once(connection, spawn_fn=spawn, max_spawn=1, board="default")
        assert not gated.spawned and get_task(connection, card).status == "todo"
        assert complete_task(connection, parent, result="Observed disposable prerequisite.", fire_lifecycle_hook=False)
        first = dispatch_once(connection, spawn_fn=spawn, max_spawn=1, board="default")
        assert first.spawned == [(card, "default", checkout)], first
        task = get_task(connection, card)
        assert task.current_run_id and children[0].poll() is None
    with connect_closing(db_path=profile / "kanban.db") as connection:
        next_tick = dispatch_once(connection, spawn_fn=spawn, max_spawn=1, board="default")
        runs = list_runs(connection, card)
        assert not next_tick.spawned and [run.id for run in runs] == [task.current_run_id]
        print(json.dumps({"card": card, "run": task.current_run_id, "workerPid": children[0].pid, "preservedParent": parent,
                          "gatedDispatches": len(gated.spawned),
                          "initialDispatches": len(first.spawned), "nextDispatches": len(next_tick.spawned)}))
finally:
    for child in children:
        child.terminate()
        child.wait(timeout=10)
