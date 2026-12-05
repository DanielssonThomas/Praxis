"""Send the reserved stop to the already-running Hermes session owner."""

import asyncio
from contextlib import contextmanager
import hashlib
import json
from pathlib import Path

from hermes_constants import reset_hermes_home_override, set_hermes_home_override
from hermes_cli.gateway_client import GatewayClientError, connect_gateway
from hermes_cli.gateway_runtime import discover_gateway_endpoint
from hermes_cli.kanban_db import _latest_event
from hermes_cli.kanban_db_connect import _try_lock_nb, _unlock
from hermes_cli.praxis_owner_stop import (accepted_stop, read_stop_request, reconcile_stop,
                                         record_stop_accepted, reserve_stop, stop_process_identity, stop_scope_is_live)
from hermes_cli.profiles import resolve_profile_env
from persistence_assembly import open_persistence_reader, profile_scope, store_location


def _session_evidence(conn, board_name, scope):
    card, run = scope["card"], scope["run"]
    attempt = conn.execute("SELECT profile FROM task_runs WHERE id=? AND task_id=?", (run, card)).fetchone()
    event = _latest_event(conn, card, "owner_admitted", run_id=run)
    if not attempt or not attempt["profile"] or not event:
        return None, None
    marker = json.loads(event["payload"])
    profile = Path(resolve_profile_env(attempt["profile"])).resolve(strict=True)
    location = store_location(profile_scope(home=profile))
    expected_request = "kanban:" + json.dumps([board_name, card, run], separators=(",", ":"))
    if (location is None or marker.get("db") != str(location.resolve(strict=True)) or not marker.get("session_id")
            or marker.get("request_id") != expected_request):
        return None, None
    with open_persistence_reader(location, patience_s=2.0) as store:
        admissions = store.admissions.match(session_id=marker["session_id"], request_id=expected_request)
    if len(admissions) != 1:
        return None, None
    native = admissions[0]
    if (native.target_session_id != marker["session_id"] or native.request_id != expected_request
            or native.payload.get("kanban_card_v1") != {"board": board_name, "task_id": card, "run_id": run}):
        return None, None
    return profile, dict(session=native.target_session_id, admission=native.admission_id,
                         generation=native.generation, epoch=native.owner_epoch, status=native.status, outcome=native.outcome)


def reviewed_stop_scope(conn, board_name, card, run):
    """Prepare immutable native review facts without claiming or stopping work."""
    _, native = _session_evidence(conn, board_name, {"card": card, "run": run})
    task = conn.execute("SELECT claim_lock FROM tasks WHERE id=? AND current_run_id=?", (card, run)).fetchone()
    if not task or not isinstance(task["claim_lock"], str) or not native or native["status"] != "started":
        return {"denied": "active-run"}
    claim = task["claim_lock"]
    identity = stop_process_identity(conn, card, run, claim)
    board = next(row[2] for row in conn.execute("PRAGMA database_list") if row[1] == "main")
    if not identity:
        return {"denied": "identity"}
    scope = dict(board=str(Path(board).resolve(strict=True)), card=card, run=run, generation=native["generation"],
                 epoch=native["epoch"], claim=hashlib.sha256(claim.encode("utf-8")).hexdigest(), identity=identity)
    if not stop_scope_is_live(conn, scope):
        return {"denied": "active-run"}
    return scope


@contextmanager
def _stop_control_lock(board):
    # Keep one local caller at the RPC edge without holding the native board's write lock.
    path = Path(board)
    lock = path.with_name(path.name + ".praxis-stop.lock")
    if lock.is_symlink():
        yield False
        return
    with lock.open("a+b") as handle:
        try:
            acquired = _try_lock_nb(handle)
        except OSError:
            acquired = False
        try:
            yield acquired
        finally:
            if acquired:
                _unlock(handle)


async def _interrupt(profile, session, is_live):
    discovered = discover_gateway_endpoint(profile)
    if discovered.state != "ready" or discovered.endpoint is None or discovered.endpoint.profile_id != str(profile):
        return False
    token = set_hermes_home_override(profile)
    try:
        async with asyncio.timeout(12), connect_gateway(endpoint=discovered.endpoint) as client:
            current = await client.rpc("prompt.receipt", session_id=session["session"], admission_id=session["admission"])
            if (current.get("status") != "started" or current.get("execution_generation") != session["generation"]
                    or current.get("admission_id") != session["admission"] or current.get("authority_epoch") != session["epoch"]
                    or not is_live()):
                return False
            result = await client.rpc("session.interrupt", session_id=session["session"],
                                      execution_generation=session["generation"])
            return result.get("execution_generation") == session["generation"]
    except (GatewayClientError, TimeoutError, OSError):
        return False
    finally:
        reset_hermes_home_override(token)


async def apply_reviewed_stop(conn, board_name, request):
    """Use the native owner's control pipe after reserving the precise board claim."""
    current = read_stop_request(conn, request)
    if current and current.get("state") != "requested":
        return current
    scope = request["scope"]
    with _stop_control_lock(scope["board"]) as acquired:
        if not acquired:
            return read_stop_request(conn, request) or {"uncertain": "The reviewed stop owner is busy"}
        current = read_stop_request(conn, request)
        if current and current.get("state") != "requested":
            return current
        profile, native = _session_evidence(conn, board_name, scope)
        if native is None:
            return current or {"denied": "session"}
        if current:
            if native["status"] != "started" or accepted_stop(conn, request):
                return current
            result = reconcile_stop(conn, request, native)
            if result.get("state") != "requested":
                return result
        else:
            result = reserve_stop(conn, request, native)
            if result.get("state") != "requested":
                return result
        if await _interrupt(profile, native, lambda: stop_scope_is_live(conn, scope)):
            record_stop_accepted(conn, request)
        return result


def observe_reviewed_stop(conn, board_name, request):
    """Reconcile exit evidence without sending a stop frame."""
    current = read_stop_request(conn, request)
    if not current or current.get("state") != "requested":
        return current or {"denied": "unrequested"}
    _, native = _session_evidence(conn, board_name, request["scope"])
    if native is None:
        return current
    return reconcile_stop(conn, request, native)
