"""Durable exact-run stop reservation for the native Kanban and session owners."""

import hashlib
import json
from pathlib import Path
import re
import time

from psutil import pid_exists

from hermes_cli import kanban_db as owner
from hermes_cli.kanban_db_dispatch import _process_fingerprint


_REQUESTED = "admitted_worker_stop"
_ACCEPTED = "accepted_worker_stop"
_SETTLED = "settled_worker_stop"
_SCOPE_KEYS = {"approval", "board", "card", "claim", "epoch", "generation", "identity", "run"}
_DIGEST = r"[a-f0-9]{64}"


def _digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True,
                                    separators=(",", ":")).encode("utf-8")).hexdigest()


def _matches(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def _positive_integer(value):
    return type(value) is int and 1 <= value <= (2 ** 53) - 1


def validate_stop_admission(request):
    if not isinstance(request, dict) or set(request) != {"operation", "scope", "digest"}:
        return {"denied": "descriptor"}
    scope = request["scope"]
    if (not _matches(r"[A-Za-z0-9_-]{1,96}", request["operation"]) or not _matches(_DIGEST, request["digest"])
            or not isinstance(scope, dict) or set(scope) != _SCOPE_KEYS
            or not all(_positive_integer(scope[key]) for key in ("epoch", "generation", "run"))
            or not all(_matches(_DIGEST, scope[key]) for key in ("approval", "claim", "identity"))
            or not _matches(r"t_[a-f0-9]{8,64}", scope["card"])
            or not isinstance(scope["board"], str) or not 1 <= len(scope["board"]) <= 32767):
        return {"denied": "descriptor"}
    try:
        if _digest(scope) != request["digest"]:
            return {"denied": "digest"}
    except UnicodeError:
        return {"denied": "descriptor"}
    return None


def _event(conn, card, run, kind):
    row = owner._latest_event(conn, card, kind, run_id=run)
    return json.loads(row["payload"]) if row else None


def _same_board(conn, scope):
    board = next(row[2] for row in conn.execute("PRAGMA database_list") if row[1] == "main")
    return str(Path(board).resolve(strict=True)) == scope["board"]


def _active_pair(conn, card, run):
    task = conn.execute("SELECT * FROM tasks WHERE id=? AND status='running' AND current_run_id=?", (card, run)).fetchone()
    attempt = conn.execute("SELECT * FROM task_runs WHERE task_id=? ORDER BY id DESC LIMIT 1", (card,)).fetchone()
    if task and attempt and attempt["id"] == run and attempt["status"] == "running" and attempt["ended_at"] is None:
        return task, attempt
    return None, None


def _recorded_processes(conn, task, attempt, claim):
    submitted = [task["worker_pid"], task["worker_started_at"]]
    if submitted != [attempt["worker_pid"], attempt["worker_started_at"]]:
        return None
    bound = _event(conn, task["id"], attempt["id"], "worker_bound")
    if not isinstance(bound, dict) or bound.get("claim_lock") != claim:
        return None
    processes = [submitted, [bound.get("pid"), bound.get("started_at")]]
    if all(_positive_integer(pid) and _matches(r"[^|]{0,256}\|[0-9]+(?:\.[0-9]+)?", birth) for pid, birth in processes):
        return processes
    return None


def stop_process_identity(conn, card, run, claim):
    task, attempt = _active_pair(conn, card, run)
    if task and task["claim_lock"] == attempt["claim_lock"] == claim:
        processes = _recorded_processes(conn, task, attempt, claim)
        return _digest(processes) if processes else None
    return None


def _requested_operation(conn, operation):
    return conn.execute("SELECT task_id,run_id,payload FROM task_events WHERE kind=? "
                        "AND json_extract(payload,'$.receipt.operation')=? LIMIT 2", (_REQUESTED, operation)).fetchall()


def _receipt(request):
    scope = request["scope"]
    return dict(operation=request["operation"], digest=request["digest"], approval=scope["approval"],
                card=scope["card"], run=scope["run"], state="requested")


def _previous(conn, request):
    rows = _requested_operation(conn, request["operation"])
    if not rows:
        return None, None
    expected = _receipt(request)
    saved = json.loads(rows[0]["payload"])
    if (len(rows) != 1 or rows[0]["task_id"] != expected["card"] or rows[0]["run_id"] != expected["run"]
            or not isinstance(saved, dict) or saved.get("receipt") != expected):
        return None, {"denied": "operation-conflict"}
    settled = _event(conn, expected["card"], expected["run"], _SETTLED)
    if isinstance(settled, dict) and settled.get("operation") == expected["operation"]:
        return saved, settled
    return saved, expected


def stop_reservation_active(conn, card):
    """Keep the exact current run out of the dispatcher's automatic reclaim path."""
    row = conn.execute("SELECT e.kind FROM tasks t JOIN task_events e ON e.task_id=t.id AND e.run_id=t.current_run_id "
                       "WHERE t.id=? AND e.kind IN (?,?) ORDER BY e.id DESC LIMIT 1", (card, _REQUESTED, _SETTLED)).fetchone()
    return bool(row and row["kind"] == _REQUESTED)


def _session(evidence):
    return {key: evidence.get(key) for key in ("session", "admission", "generation", "epoch")}


def _current_claim(task, attempt, fingerprint):
    claim = task["claim_lock"]
    if (isinstance(claim, str) and claim.startswith(owner._host_prefix()) and claim == attempt["claim_lock"]
            and hashlib.sha256(claim.encode("utf-8")).hexdigest() == fingerprint):
        return claim
    return None


def _live_processes(conn, task, attempt, claim, identity):
    processes = _recorded_processes(conn, task, attempt, claim)
    if processes and _digest(processes) == identity and all(_process_fingerprint(pid) == birth for pid, birth in processes):
        return processes
    return None


def stop_scope_is_live(conn, scope):
    """Recheck the original claim and both process births at the native call boundary."""
    with owner.write_txn(conn):
        task, attempt = _active_pair(conn, scope["card"], scope["run"])
        claim = _current_claim(task, attempt, scope["claim"]) if task else None
        return bool(claim and type(task["claim_expires"]) is int and task["claim_expires"] > int(time.time())
                    and _live_processes(conn, task, attempt, claim, scope["identity"]))


def accepted_stop(conn, request):
    scope = request["scope"]
    observed = _event(conn, scope["card"], scope["run"], _ACCEPTED)
    return isinstance(observed, dict) and observed == _receipt(request)


def record_stop_accepted(conn, request):
    with owner.write_txn(conn):
        saved, state = _previous(conn, request)
        if saved and state["state"] == "requested" and not accepted_stop(conn, request):
            owner._append_event(conn, state["card"], _ACCEPTED, state, run_id=state["run"])


def read_stop_request(conn, request):
    invalid = validate_stop_admission(request)
    if invalid:
        return invalid
    if not _same_board(conn, request["scope"]):
        return {"denied": "board"}
    _, prior = _previous(conn, request)
    return prior


def reserve_stop(conn, request, evidence):
    """Commit the reservation for a session owner's already authorized effective admission."""
    invalid = validate_stop_admission(request)
    if invalid:
        return invalid
    scope = request["scope"]
    card, run = scope["card"], scope["run"]
    with owner.write_txn(conn):
        if not _same_board(conn, scope):
            return {"denied": "board"}
        _, prior = _previous(conn, request)
        if prior:
            return prior
        task, attempt = _active_pair(conn, card, run)
        if task is None:
            return {"denied": "active-run"}
        claim = _current_claim(task, attempt, scope["claim"])
        if not claim:
            return {"denied": "claim"}
        if type(task["claim_expires"]) is not int or task["claim_expires"] <= int(time.time()):
            return {"denied": "claim-expired"}
        if (evidence.get("generation") != scope["generation"] or evidence.get("status") != "started"
                or evidence.get("epoch") != scope["epoch"]):
            return {"denied": "generation"}
        marker = _event(conn, card, run, "owner_admitted")
        if (not isinstance(marker, dict) or not evidence.get("session") or not evidence.get("admission")
                or marker.get("session_id") != evidence["session"]):
            return {"denied": "session"}
        processes = _live_processes(conn, task, attempt, claim, scope["identity"])
        if not processes:
            return {"denied": "identity"}
        if stop_reservation_active(conn, card):
            return {"denied": "stop-pending"}
        receipt = _receipt(request)
        owner._append_event(conn, card, _REQUESTED,
                            {"receipt": receipt, "session": _session(evidence), "processes": processes}, run_id=run)
        return receipt


def _exact_process_exited(pid, birth):
    if not pid_exists(pid):
        return True
    observed = _process_fingerprint(pid)
    return observed is not None and observed != birth


def reconcile_stop(conn, request, evidence):
    """Confirm the exact exit or report the durable request while it is unresolved."""
    invalid = validate_stop_admission(request)
    if invalid:
        return invalid
    scope = request["scope"]
    card, run = scope["card"], scope["run"]
    with owner.write_txn(conn):
        if not _same_board(conn, scope):
            return {"denied": "board"}
        saved, prior = _previous(conn, request)
        if not saved:
            return prior or {"denied": "unrequested"}
        if prior["state"] != "requested":
            return prior
        if _session(evidence) != saved["session"]:
            return {"denied": "generation"}
        if evidence.get("status") != "terminal":
            return prior
        if not all(_exact_process_exited(pid, birth) for pid, birth in saved["processes"]):
            return prior
        task, attempt = _active_pair(conn, card, run)
        claim = task["claim_lock"] if task else None
        same_claim = (isinstance(claim, str) and claim == attempt["claim_lock"]
                      and hashlib.sha256(claim.encode("utf-8")).hexdigest() == scope["claim"]
                      and _recorded_processes(conn, task, attempt, claim) == saved["processes"])
        if evidence.get("outcome") != "interrupted" or not same_claim:
            settled = {**prior, "state": "superseded"}
        else:
            reason = "Operator stopped this worker. Review the retained checkout before resuming."
            conn.execute("UPDATE tasks SET status='blocked',block_kind='needs_input',claim_lock=NULL,claim_expires=NULL,"
                         "worker_pid=NULL,worker_started_at=NULL,last_heartbeat_at=NULL WHERE id=?", (card,))
            owner._end_run(conn, card, status="blocked", outcome="interrupted", summary=reason)
            owner._append_event(conn, card, "blocked", {"kind": "needs_input", "reason": reason}, run_id=run)
            settled = {**prior, "state": "confirmed", "outcome": "interrupted"}
        owner._append_event(conn, card, _SETTLED, settled, run_id=run)
        return settled
