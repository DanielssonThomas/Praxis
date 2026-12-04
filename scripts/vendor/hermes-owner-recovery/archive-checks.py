"""Use only a private Windows qualification profile and its native owner."""
import hashlib
import json
import os
from pathlib import Path
from runpy import run_path
import subprocess
import sys

if not sys.argv[1:]:
    helper = Path(os.environ["QUALIFICATION_SOURCE"]) / "praxis-hermes-triage-recovery.py"
    assert run_path(str(helper))["verified_owner"]()

from hermes_cli import kanban_db as owner
from hermes_cli.kanban_db_connect import connect_closing, init_db
from hermes_cli.kanban_db_dispatch import _process_fingerprint, adopt_worker_pid


root = Path(os.environ["QUALIFICATION_ROOT"]).resolve(strict=True)
profile = Path(os.environ["HERMES_HOME"])
assert os.name == "nt" and root.drive.upper() == "D:" and profile == root / "profile"
assert Path(os.environ["HERMES_KANBAN_HOME"]) == profile
assert not (profile / "kanban.db").exists(), "Qualification requires a fresh native board"

db = init_db(db_path=profile / "kanban.db")


def new_card(connection):
    return owner.create_task(connection, title="Disposable archive fixture", body="Preserve the intake contents.",
                             assignee="fixture", project_id="")


def claim(connection, card):
    return owner.claim_task(connection, card, expect_assignee="fixture").current_run_id


def complete(connection, card, run):
    assert owner.complete_task(connection, card, expected_run_id=run, summary="Completed the disposable fixture",
                               fire_lifecycle_hook=False)


def request(card, run, operation="fixture-archive", **override):
    scope = dict(board=str(db), card=card, run=run, approval="a" * 64)
    scope.update(override)
    digest = hashlib.sha256(json.dumps(scope, sort_keys=True, ensure_ascii=False,
                                        separators=(",", ":")).encode()).hexdigest()
    return dict(operation=operation, scope=scope, digest=digest)


def history(connection, card):
    return [dict(row) for row in connection.execute("SELECT * FROM task_runs WHERE task_id=? ORDER BY id", (card,))]


def proof(connection, card, run, process, birth):
    claim = connection.execute("SELECT claim_lock FROM task_runs WHERE id=?", (run,)).fetchone()[0]
    with owner.write_txn(connection):
        owner._append_event(connection, card, "worker_bound", dict(pid=process.pid, started_at=birth, claim_lock=claim),
                            run_id=run)
        owner._append_event(connection, card, "worker_result", dict(pid=process.pid, exit_code=0, claim_lock=claim),
                            run_id=run)


def exercise(invoke, baseline=False):
    with connect_closing(db_path=db) as connection:
        card = new_card(connection)
        prior = claim(connection, card)
        assert owner.block_task(connection, card, reason="Review before the next attempt", kind="needs_input",
                                expected_run_id=prior)
        assert owner.unblock_task(connection, card)
        latest = claim(connection, card)
        complete(connection, card, latest)
        original = history(connection, card)
        assert prior < latest and len(original) == 2
        denied = invoke(connection, request(card, prior))
        assert denied == {"denied": "latest-run"}, f"Earlier reviewed run was not refused: {denied!r}"
        assert owner.get_task(connection, card).status == "done"
        assert history(connection, card) == original
        if baseline:
            return
        assert invoke(connection, request(card, latest, board=str(db.with_name("different.db")))) == {"denied": "board"}
        assert invoke(connection, request("t_00000000", latest)) == {"denied": "card"}
        assert invoke(connection, request(card, latest)) == {"denied": "worker-unsettled"}
        assert owner.get_task(connection, card).status == "done"
        assert history(connection, card) == original

        running = new_card(connection)
        live_run = claim(connection, running)
        running_history = history(connection, running)
        assert invoke(connection, request(running, live_run)) == {"denied": "live-claim"}
        assert owner.get_task(connection, running).current_run_id == live_run
        assert history(connection, running) == running_history

        expected = request(card, latest)
        # A harmless local subprocess models the brief interval between a terminal
        # record and the worker's exit. Cleanup applies only to this owned probe.
        with subprocess.Popen([sys.executable, "-I", "-B", "-c", "import time; time.sleep(20)"],
                              creationflags=subprocess.CREATE_NO_WINDOW) as child:
            try:
                birth = _process_fingerprint(child.pid)
                assert birth
                proof(connection, card, latest, child, birth)
                assert invoke(connection, expected) == {"denied": "worker-unsettled"}
                assert child.poll() is None
                assert owner.get_task(connection, card).status == "done"
            finally:
                child.terminate()
                child.wait(timeout=5)

        # Exercise the actual task fields Hermes preserves after a native completion.
        completed_with_worker = new_card(connection)
        settled_run = claim(connection, completed_with_worker)
        with subprocess.Popen([sys.executable, "-I", "-B", "-c", "import time; time.sleep(20)"],
                              creationflags=subprocess.CREATE_NO_WINDOW) as registered:
            try:
                birth = _process_fingerprint(registered.pid)
                assert birth and adopt_worker_pid(connection, completed_with_worker, settled_run, registered.pid)
                complete(connection, completed_with_worker, settled_run)
                row = connection.execute("SELECT worker_pid,worker_started_at FROM tasks WHERE id=?",
                                         (completed_with_worker,)).fetchone()
                assert row["worker_pid"] is None and row["worker_started_at"] == birth
                proof(connection, completed_with_worker, settled_run, registered, birth)
                reviewed_registered = request(completed_with_worker, settled_run, operation="registered-worker-archive")
                assert invoke(connection, reviewed_registered) == {"denied": "worker-unsettled"}
                assert registered.poll() is None
            finally:
                registered.terminate()
                registered.wait(timeout=5)
        registered_history = history(connection, completed_with_worker)
        assert invoke(connection, reviewed_registered).get("archived") == "archived"
        assert history(connection, completed_with_worker) == registered_history

        result = invoke(connection, expected)
        assert result == dict(operation=expected["operation"], digest=expected["digest"], approval="a" * 64,
                              card=card, run=latest, archived="archived")
        assert owner.get_task(connection, card).status == "archived"
        assert history(connection, card) == original

    with connect_closing(db_path=db) as reopened:
        assert invoke(reopened, expected) == result, "The same archive receipt must survive a lost reply and reconnect"
        assert invoke(reopened, request(card, latest, approval="b" * 64)) == {"denied": "operation-conflict"}
        assert invoke(reopened, request(card, latest, operation="other-archive")) == {"denied": "state"}
        assert history(reopened, card) == original
        events = reopened.execute("SELECT kind,run_id FROM task_events WHERE task_id=? "
                                  "AND kind IN ('archived','admitted_settled_archive') ORDER BY id", (card,)).fetchall()
        assert [tuple(event) for event in events] == [("archived", latest), ("admitted_settled_archive", latest)]
    print("settled archive: prior and live attempts refused, exact archive persisted, history and replay verified")


if __name__ == "__main__":
    if sys.argv[1:] == ["--baseline"]:
        def generic_archive(connection, descriptor):
            assert owner.archive_task(connection, descriptor["scope"]["card"])
            return {"archived": "archived"}
        exercise(generic_archive, baseline=True)
    elif sys.argv[1:] == ["--candidate-source"]:
        # Independent owner module before the shared managed package is re-pinned.
        module = run_path(str(Path(__file__).with_name("settled-archive.py")))
        exercise(module["archive_reviewed_run"])
    else:
        from hermes_cli.praxis_owner_archive import archive_reviewed_run
        exercise(archive_reviewed_run)
