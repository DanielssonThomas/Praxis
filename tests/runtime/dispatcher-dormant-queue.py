"""Qualify dormant dispatcher admissions against pinned Windows Hermes primitives."""

from contextlib import closing
import os
from pathlib import Path
import runpy
import sqlite3
import subprocess
import sys
import tempfile


def claims_and_receipt(read_board, home):
    _, claims, queue, paths = read_board(home)
    return claims, queue, paths


def ready_and_dependency_fixture(read_board, kb, home):
    path = kb.init_db()
    with closing(sqlite3.connect(path)) as db:
        db.executemany("INSERT INTO tasks (id,title,status,assignee,created_at) VALUES (?,?,?,?,?)", [
            ("ready", "Dormant ready card", "ready", None, 1),
            ("parent", "Unresolved parent", "triage", "fixture", 1),
            ("todo", "Dependent card", "todo", "fixture", 1),
        ])
        db.execute("INSERT INTO task_links(parent_id,child_id) VALUES (?,?)", ("parent", "todo"))
        db.commit()
        claims, queue, paths = claims_and_receipt(read_board, home)
        assert claims == {"active": 0, "queued": 0, "uncertain": 0, "dormant": 3}
        assert paths == [path]
        db.execute("UPDATE tasks SET id = 'substituted' WHERE id = 'ready'")
        db.commit()
        changed, changed_queue, _ = claims_and_receipt(read_board, home)
        assert changed == claims and changed_queue != queue
        db.execute("UPDATE tasks SET assignee = 'fixture' WHERE id = 'substituted'")
        db.execute("UPDATE tasks SET status = 'scheduled' WHERE id = 'todo'")
        db.commit()
        claims, _, _ = claims_and_receipt(read_board, home)
        assert claims["queued"] == 2
    return path


def require_strict_lock(lock, board):
    lock_path = board.with_name(board.name + ".dispatch.lock")
    try:
        with lock(board):
            raise AssertionError("A missing native tick lock was accepted.")
    except FileNotFoundError:
        pass
    lock_path.touch(exist_ok=False)
    holder = """
from pathlib import Path
import sys
from hermes_cli.kanban_db_connect import _dispatch_tick_lock
with _dispatch_tick_lock(Path(sys.argv[1])) as held:
    print('yes' if held else 'no', flush=True)
    sys.stdin.buffer.read(1)
"""
    command = [sys.executable, "-I", "-B", "-c", holder, str(board)]
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as held:
        try:
            assert held.stdout.readline().strip() == b"yes"
            try:
                with lock(board):
                    raise AssertionError("An in-flight native tick was accepted.")
            except (OSError, ValueError):
                pass
        finally:
            held.stdin.close()
    with lock(board):
        pass


def main():
    if os.name != "nt":
        raise RuntimeError("The dispatcher lock is qualified only on Windows.")
    helper = Path(__file__).resolve().parents[2] / "scripts" / "hermes" / "dispatcher-transfer.py"
    with tempfile.TemporaryDirectory(prefix="praxis-dispatch-admission-") as directory:
        home = Path(directory).resolve(strict=True)
        os.environ["HERMES_HOME"] = str(home)
        os.environ["HERMES_KANBAN_HOME"] = str(home)
        from hermes_cli import kanban_db as kb

        native = runpy.run_path(str(helper))
        board = ready_and_dependency_fixture(native["prepared_board_family"], kb, home)
        require_strict_lock(native["exact_tick_lock"], board)
    print("Dormant snapshots, scheduled admission and native exclusive tick locking passed.")


if __name__ == "__main__":
    main()
