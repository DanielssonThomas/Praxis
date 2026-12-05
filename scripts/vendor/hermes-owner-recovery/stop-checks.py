"""Exercise stop admission and confirmation on a fresh native Windows board."""

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys

from hermes_cli import kanban_db as owner
from hermes_cli.kanban_db_connect import connect_closing, init_db
from hermes_cli.kanban_db_dispatch import _process_fingerprint, _set_worker_pid


root = Path(os.environ["QUALIFICATION_ROOT"]).resolve(strict=True)
profile = Path(os.environ["HERMES_HOME"])
assert os.name == "nt" and root.drive.upper() == "D:" and profile == root / "profile"
assert Path(os.environ["HERMES_KANBAN_HOME"]) == profile
assert not (profile / "kanban.db").exists()
board = init_db(db_path=profile / "kanban.db")
spec = importlib.util.spec_from_file_location("candidate_stop", Path(__file__).with_name("worker-stop.py"))
stop = importlib.util.module_from_spec(spec)
spec.loader.exec_module(stop)


def sha256(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def request(scope, operation="fixture-stop"):
    body = json.dumps(scope, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return {"scope": scope, "operation": operation, "digest": sha256(body)}


def fixture_worker():
    # This interpreter is a disposable process created by this fixture. It
    # exits on EOF to prove the stop owner never has to signal a raw PID.
    return subprocess.Popen([sys.executable, "-I", "-B", "-c", "import sys; sys.stdin.read()"],
                            stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


with fixture_worker() as submitter, fixture_worker() as interpreter:
    try:
        with connect_closing(db_path=board) as conn:
            card = owner.create_task(conn, title="Disposable stop fixture", assignee="default", project_id="")
            task = owner.claim_task(conn, card, expect_assignee="default")
            run, claim = task.current_run_id, task.claim_lock
            worker_identity = _process_fingerprint(interpreter.pid)
            assert worker_identity
            _set_worker_pid(conn, card, submitter.pid, run_id=run, claim_lock=claim)
            native_session = {"session": "session_fixture", "admission": "admission_fixture", "epoch": 2, "generation": 3}
            native_marker = {"request_id": f'kanban:["default","{card}",{run}]', "session_id": native_session["session"]}
            with owner.write_txn(conn):
                owner._append_event(conn, card, "owner_admitted", native_marker, run_id=run)
                owner._append_event(conn, card, "worker_bound", {
                    "claim_lock": claim, "pid": interpreter.pid, "started_at": worker_identity,
                }, run_id=run)
            scope = {"approval": "a" * 64, "board": str(board), "card": card, "run": run,
                     "claim": sha256(claim), "generation": native_session["generation"], "epoch": native_session["epoch"],
                     "identity": stop.stop_process_identity(conn, card, run, claim)}
            approved = request(scope)
            playing = dict(native_session, status="started", outcome=None)
            interrupted = dict(native_session, status="terminal", outcome="interrupted")
            assert stop.reserve_stop(conn, request(dict(scope, run=run + 1)), playing) == {"denied": "active-run"}
            assert stop.reserve_stop(conn, request(dict(scope, claim="c" * 64)), playing) == {"denied": "claim"}
            assert stop.reserve_stop(conn, approved, dict(playing, generation=4)) == {"denied": "generation"}
            assert stop.reserve_stop(conn, approved, dict(playing, epoch=3)) == {"denied": "generation"}
            assert stop.reserve_stop(conn, request(dict(scope, identity="b" * 64)), playing) == {"denied": "identity"}
            accepted = stop.reserve_stop(conn, approved, playing)
            assert accepted["state"] == "requested" and accepted["run"] == run
            assert stop.stop_reservation_active(conn, card)
            assert stop.stop_scope_is_live(conn, scope)
            assert stop.reserve_stop(conn, request(scope, "competing-stop"), playing) == {"denied": "stop-pending"}
            assert stop.reserve_stop(conn, approved, playing) == accepted
            assert stop.reconcile_stop(conn, approved, dict(interrupted, epoch=3)) == {"denied": "generation"}
            assert stop.reconcile_stop(conn, approved, interrupted) == accepted
            assert owner.get_task(conn, card).status == "running"
        submitter.stdin.close()
        interpreter.stdin.close()
        assert submitter.wait(10) == interpreter.wait(10) == 0
        with connect_closing(db_path=board) as conn:
            assert not stop.stop_scope_is_live(conn, scope)
            confirmed = stop.reconcile_stop(conn, approved, interrupted)
            assert confirmed["state"] == "confirmed" and confirmed["outcome"] == "interrupted"
            assert stop.reconcile_stop(conn, approved, interrupted) == confirmed
            assert not stop.stop_reservation_active(conn, card)
            task = owner.get_task(conn, card)
            history = conn.execute("SELECT id, status, outcome FROM task_runs WHERE task_id=?", (card,)).fetchall()
            assert len(history) == 1 and tuple(history[0]) == (run, "blocked", "interrupted")
            assert task.status == "blocked" and task.current_run_id is None and task.consecutive_failures == 0
            owner.recompute_ready(conn)
            assert owner.get_task(conn, card).status == "blocked"
    finally:
        for process in (submitter, interpreter):
            if not process.stdin.closed:
                process.stdin.close()

print("worker stop: exact reservation replayed, live exit withheld, interrupted run held without retry")
