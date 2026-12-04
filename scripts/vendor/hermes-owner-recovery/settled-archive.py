"""Hermes owner transaction for a previously reviewed, settled worker run."""

import hashlib
import json
from pathlib import Path
import re

from psutil import pid_exists

from hermes_cli.kanban_db import _append_event, _host_prefix, write_txn


_RECEIPT_EVENT = "admitted_settled_archive"
_SCOPE_KEYS = {"approval", "board", "card", "run"}
_DIGEST = r"[a-f0-9]{64}"


def validate_archive_admission(request):
    if not isinstance(request, dict) or set(request) != {"operation", "scope", "digest"}:
        return {"denied": "descriptor"}
    operation, scope, digest = request["operation"], request["scope"], request["digest"]
    if (not isinstance(operation, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,96}", operation)
            or not isinstance(digest, str) or not re.fullmatch(_DIGEST, digest)
            or not isinstance(scope, dict) or set(scope) != _SCOPE_KEYS
            or type(scope["run"]) is not int or not 1 <= scope["run"] <= (2 ** 53) - 1
            or any(not isinstance(scope[key], str) for key in ("approval", "board", "card"))
            or not re.fullmatch(_DIGEST, scope["approval"])
            or not re.fullmatch(r"t_[a-f0-9]{8,64}", scope["card"])
            or not 1 <= len(scope["board"]) <= 32767):
        return {"denied": "descriptor"}
    try:
        scope["board"].encode("utf-8", "strict")
    except UnicodeError:
        return {"denied": "descriptor"}
    return None


def _worker_is_settled(connection, card, latest):
    # A terminal task row can precede exit of its dispatcher and bound interpreter.
    # Keep the canonical attempt records and decline while any recorded PID is live.
    claim = latest["claim_lock"] or ""
    if not claim.startswith(_host_prefix()):
        return False
    owners, results, pids = [], [], set()
    events = connection.execute(
        "SELECT run_id,kind,payload FROM task_events WHERE task_id=? "
        "AND kind IN ('spawned','worker_bound','worker_registered','worker_result') "
        "AND run_id IS NOT NULL LIMIT 326", (card,),
    ).fetchall()
    if len(events) == 326:
        return False
    if latest["worker_pid"] is not None:
        pids.add(latest["worker_pid"])
    for event in events:
        payload = json.loads(event["payload"])
        if not isinstance(payload, dict) or type(payload.get("pid")) is not int or payload["pid"] <= 0:
            return False
        pids.add(payload["pid"])
        if event["run_id"] == latest["id"]:
            if event["kind"] == "worker_bound":
                owners.append(payload)
            elif event["kind"] == "worker_result":
                results.append(payload)
    if len(owners) != 1 or len(results) != 1:
        return False
    owner, result = owners[0], results[0]
    return (owner["pid"] == result["pid"] and owner.get("claim_lock") == result.get("claim_lock") == claim
            and isinstance(owner.get("started_at"), str)
            and re.fullmatch(r"[^|]{0,256}\|[0-9]+(?:\.[0-9]+)?", owner["started_at"]) is not None
            and type(result.get("exit_code")) is int and result["exit_code"] == 0
            and all(type(pid) is int and pid > 0 and not pid_exists(pid) for pid in pids))


def archive_reviewed_run(connection, request):
    """Verify and record archive in one native transaction without terminating workers."""
    invalid = validate_archive_admission(request)
    if invalid:
        return invalid
    operation, scope = request["operation"], request["scope"]
    digest = hashlib.sha256(json.dumps(scope, sort_keys=True, ensure_ascii=False,
                                        separators=(",", ":")).encode()).hexdigest()
    if request["digest"] != digest:
        return {"denied": "digest"}
    card, run, approval = scope["card"], scope["run"], scope["approval"]
    receipt = dict(operation=operation, digest=digest, approval=approval, card=card, run=run, archived="archived")
    with write_txn(connection):
        board = next(row[2] for row in connection.execute("PRAGMA database_list") if row[1] == "main")
        if str(Path(board).resolve(strict=True)) != scope["board"]:
            return {"denied": "board"}
        existing = connection.execute(
            "SELECT task_id,run_id,payload FROM task_events WHERE kind=? "
            "AND json_extract(payload,'$.operation')=? LIMIT 2", (_RECEIPT_EVENT, operation),
        ).fetchall()
        if existing:
            event = existing[0]
            if len(existing) == 1 and event["task_id"] == card and event["run_id"] == run and json.loads(event["payload"]) == receipt:
                return receipt
            return {"denied": "operation-conflict"}
        task = connection.execute(
            "SELECT status,claim_lock,claim_expires,worker_pid,worker_started_at,current_run_id FROM tasks WHERE id=?",
            (card,),
        ).fetchone()
        if not task:
            return {"denied": "card"}
        if task["status"] == "running" or any(task[key] is not None for key in (
                "claim_lock", "claim_expires", "worker_pid", "worker_started_at", "current_run_id")):
            return {"denied": "live-claim"}
        if task["status"] != "done":
            return {"denied": "state"}
        latest = connection.execute(
            "SELECT id,status,outcome,ended_at,claim_lock,worker_pid FROM task_runs "
            "WHERE task_id=? ORDER BY id DESC LIMIT 1", (card,),
        ).fetchone()
        if not latest or latest["id"] != run:
            return {"denied": "latest-run"}
        if (latest["status"] != "done" or latest["outcome"] != "completed" or latest["ended_at"] is None
                or connection.execute("SELECT 1 FROM task_runs WHERE task_id=? AND "
                                      "(status='running' OR ended_at IS NULL) LIMIT 1", (card,)).fetchone()):
            return {"denied": "run-unsettled"}
        if not _worker_is_settled(connection, card, latest):
            return {"denied": "worker-unsettled"}
        # Done and archived have identical parent eligibility. Leave worktree
        # retention to the existing Praxis observer once it reads this receipt.
        connection.execute("UPDATE tasks SET status='archived' WHERE id=?", (card,))
        _append_event(connection, card, "archived", None, run_id=run)
        _append_event(connection, card, _RECEIPT_EVENT, receipt, run_id=run)
        return receipt
