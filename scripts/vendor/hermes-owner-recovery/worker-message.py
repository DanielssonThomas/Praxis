"""Append a reviewed card comment under the current Hermes run claim."""

import hashlib
import json
from pathlib import Path
import re
import time

from hermes_cli.kanban_db import _append_event, _host_prefix, add_comment, write_txn


_RECEIPT_EVENT = "admitted_worker_message"
_SCOPE_KEYS = {"approval", "author", "board", "card", "claim", "run", "text"}
_DIGEST = r"[a-f0-9]{64}"
_MAX_MESSAGE_LENGTH = 1000


def validate_message_admission(request):
    if not isinstance(request, dict) or set(request) != {"operation", "scope", "digest"}:
        return {"denied": "descriptor"}
    operation, scope, digest = request["operation"], request["scope"], request["digest"]
    if (not isinstance(operation, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,96}", operation)
            or not isinstance(digest, str) or not re.fullmatch(_DIGEST, digest)
            or not isinstance(scope, dict) or set(scope) != _SCOPE_KEYS
            or type(scope["run"]) is not int or not 1 <= scope["run"] <= (2 ** 53) - 1
            or any(not isinstance(scope[key], str) for key in _SCOPE_KEYS - {"run"})
            or any(not re.fullmatch(_DIGEST, scope[key]) for key in ("approval", "claim"))
            or not re.fullmatch(r"t_[a-f0-9]{8,64}", scope["card"])
            or not re.fullmatch(r"principal_[A-Za-z0-9][A-Za-z0-9._-]{0,127}", scope["author"])
            or not 1 <= len(scope["board"]) <= 32767):
        return {"denied": "descriptor"}
    text = scope["text"]
    if (not 1 <= len(text) <= _MAX_MESSAGE_LENGTH or text.strip() != text
            or any(ord(char) < 32 and char not in "\n\t" or ord(char) == 127 for char in text)):
        return {"denied": "descriptor"}
    try:
        for key in ("board", "text"):
            scope[key].encode("utf-8", "strict")
    except UnicodeError:
        return {"denied": "descriptor"}
    return None


def _prior_receipt(connection, events, scope, expected):
    if len(events) != 1 or events[0]["task_id"] != scope["card"] or events[0]["run_id"] != scope["run"]:
        return {"denied": "operation-conflict"}
    receipt = json.loads(events[0]["payload"])
    comment_id = receipt.get("commentId") if isinstance(receipt, dict) else None
    if type(comment_id) is not int or comment_id <= 0 or receipt != {**expected, "commentId": comment_id}:
        return {"denied": "operation-conflict"}
    comment = connection.execute(
        "SELECT id FROM task_comments WHERE id=? AND task_id=? AND author=? AND body=?",
        (comment_id, scope["card"], scope["author"], scope["text"]),
    ).fetchone()
    return receipt if comment else {"denied": "operation-conflict"}


def append_reviewed_message(connection, request):
    """Commit a card comment and its queued receipt together. Leave delivery to Hermes."""
    invalid = validate_message_admission(request)
    if invalid:
        return invalid
    operation, scope = request["operation"], request["scope"]
    digest = hashlib.sha256(json.dumps(scope, sort_keys=True, ensure_ascii=False,
                                        separators=(",", ":")).encode()).hexdigest()
    if request["digest"] != digest:
        return {"denied": "digest"}
    card, run = scope["card"], scope["run"]
    expected = dict(operation=operation, digest=digest, approval=scope["approval"], card=card, run=run, state="queued")
    with write_txn(connection):
        board = next(row[2] for row in connection.execute("PRAGMA database_list") if row[1] == "main")
        if str(Path(board).resolve(strict=True)) != scope["board"]:
            return {"denied": "board"}
        events = connection.execute(
            "SELECT task_id,run_id,payload FROM task_events WHERE kind=? "
            "AND json_extract(payload,'$.operation')=? LIMIT 2", (_RECEIPT_EVENT, operation),
        ).fetchall()
        if events:
            return _prior_receipt(connection, events, scope, expected)
        task = connection.execute(
            "SELECT status,current_run_id,claim_lock,claim_expires FROM tasks WHERE id=?", (card,),
        ).fetchone()
        if not task:
            return {"denied": "card"}
        attempt = connection.execute(
            "SELECT id,status,ended_at,claim_lock FROM task_runs WHERE task_id=? ORDER BY id DESC LIMIT 1", (card,),
        ).fetchone()
        if (task["status"] != "running" or task["current_run_id"] != run or not attempt
                or attempt["id"] != run or attempt["status"] != "running" or attempt["ended_at"] is not None):
            return {"denied": "active-run"}
        claim = task["claim_lock"]
        if (not isinstance(claim, str) or not claim.startswith(_host_prefix()) or claim != attempt["claim_lock"]
                or hashlib.sha256(claim.encode()).hexdigest() != scope["claim"]):
            return {"denied": "claim"}
        if type(task["claim_expires"]) is not int or task["claim_expires"] <= int(time.time()):
            return {"denied": "claim-expired"}
        receipt = {**expected, "commentId": add_comment(connection, card, scope["author"], scope["text"])}
        _append_event(connection, card, _RECEIPT_EVENT, receipt, run_id=run)
        return receipt
