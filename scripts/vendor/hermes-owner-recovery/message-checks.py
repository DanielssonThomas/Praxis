"""Verify the conditional message owner using a disposable native Windows board."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

from hermes_cli import kanban_db as owner
from hermes_cli.kanban_db_connect import connect_closing, init_db


root = Path(os.environ["QUALIFICATION_ROOT"]).resolve(strict=True)
profile = Path(os.environ["HERMES_HOME"])
assert os.name == "nt" and root.drive.upper() == "D:" and profile == root / "profile"
assert Path(os.environ["HERMES_KANBAN_HOME"]) == profile
assert not (profile / "kanban.db").exists(), "Message qualification requires a fresh native board"
db = init_db(db_path=profile / "kanban.db")


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False,
                                     separators=(",", ":")).encode()).hexdigest()


def fingerprint(value):
    return hashlib.sha256(value.encode()).hexdigest()


def request(card, run, claim, operation="fixture-message", **override):
    scope = dict(board=str(db), card=card, run=run, claim=fingerprint(claim), approval="a" * 64,
                 author="principal_fixture", text="Continue the approved work.\nUse the résumé.")
    scope.update(override)
    return dict(operation=operation, scope=scope, digest=digest(scope))


def state(connection, card):
    task = dict(connection.execute("SELECT * FROM tasks WHERE id=?", (card,)).fetchone())
    history = [dict(row) for row in connection.execute("SELECT * FROM task_runs WHERE task_id=? ORDER BY id", (card,))]
    return task, history


def exercise(invoke, baseline=False):
    with connect_closing(db_path=db) as connection:
        card = owner.create_task(connection, title="Disposable message fixture", body="Keep the approved work.",
                                 assignee="fixture", project_id="")
        stale = owner.claim_task(connection, card, expect_assignee="fixture")
        assert owner.block_task(connection, card, reason="Review the first attempt", kind="needs_input",
                                expected_run_id=stale.current_run_id)
        assert owner.unblock_task(connection, card)
        current = owner.claim_task(connection, card, expect_assignee="fixture")
        assert current.current_run_id > stale.current_run_id
        denied = invoke(connection, request(card, stale.current_run_id, stale.claim_lock))
        assert denied == {"denied": "active-run"}, f"Earlier attempt received a message: {denied!r}"
        assert owner.list_comments(connection, card) == []
        if baseline:
            return

        run, claim = current.current_run_id, current.claim_lock
        original = state(connection, card)
        assert invoke(connection, request(card, run, claim, board=str(db.with_name("foreign.db")))) == {"denied": "board"}
        assert invoke(connection, request(card, run, "another-claim")) == {"denied": "claim"}
        assert invoke(connection, request(card, run, claim, text="   ")) == {"denied": "descriptor"}
        assert invoke(connection, request(card, run, claim, text="x" * 1001)) == {"denied": "descriptor"}
        assert invoke(connection, request(card, run, claim, text="contained\x00control")) == {"denied": "descriptor"}
        assert invoke(connection, {**request(card, run, claim), "digest": "b" * 64}) == {"denied": "digest"}
        with owner.write_txn(connection):
            connection.execute("UPDATE tasks SET claim_expires=0 WHERE id=?", (card,))
        assert invoke(connection, request(card, run, claim)) == {"denied": "claim-expired"}
        with owner.write_txn(connection):
            connection.execute("UPDATE tasks SET claim_expires=? WHERE id=?", (original[0]["claim_expires"], card))
        assert owner.list_comments(connection, card) == []
        assert state(connection, card) == original

        expected = request(card, run, claim)
        with ThreadPoolExecutor(max_workers=2) as writers:
            initial = writers.submit(invoke, None, expected)
            duplicate = writers.submit(invoke, None, expected)
            receipt = initial.result()
            assert duplicate.result() == receipt
        comments = owner.list_comments(connection, card)
        assert len(comments) == 1
        comment = comments[0]
        assert comment.body == expected["scope"]["text"] and comment.author == expected["scope"]["author"]
        assert receipt == dict(operation=expected["operation"], digest=expected["digest"], approval="a" * 64,
                               card=card, run=run, commentId=comment.id, state="queued")
        assert state(connection, card) == original

    with connect_closing(db_path=db) as reopened:
        assert invoke(reopened, expected) == receipt
        assert invoke(reopened, request(card, run, claim, text="Different guidance")) == {"denied": "operation-conflict"}
        events = reopened.execute("SELECT run_id,payload FROM task_events WHERE task_id=? AND kind=?",
                                  (card, "admitted_worker_message")).fetchall()
        assert len(events) == 1 and events[0]["run_id"] == run and json.loads(events[0]["payload"]) == receipt
        assert state(reopened, card) == original
        assert len(owner.list_comments(reopened, card)) == 1
    print("worker message: stale claims refused, concurrent writers shared one queued receipt, and native history preserved")


if __name__ == "__main__":
    if sys.argv[1:] == ["--baseline"]:
        def append_without_admission(connection, descriptor):
            scope = descriptor["scope"]
            return {"commentId": owner.add_comment(connection, scope["card"], scope["author"], scope["text"])}
        exercise(append_without_admission, baseline=True)
    else:
        helper = Path(os.environ["QUALIFICATION_SOURCE"]) / "praxis-hermes-triage-recovery.py"

        def invoke_helper(connection, descriptor):
            process = subprocess.run([sys.executable, "-I", "-B", str(helper), "--append-message"],
                                     input=json.dumps(descriptor), text=True, capture_output=True, check=True,
                                     timeout=15, encoding="utf-8")
            return json.loads(process.stdout)

        exercise(invoke_helper)
