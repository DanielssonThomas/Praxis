"""Read the exact managed native gateways and their shared prepared board family."""

from contextlib import closing, redirect_stdout
from hashlib import sha256
import io
import json
import os
from pathlib import Path
import re
import sqlite3
import sys

import psutil

from gateway.control_socket import identify_gateway, query_gateway_control
from gateway.status import get_running_pid_identity_strict, _is_gateway_runtime_lock_active_strict
from hermes_cli import kanban_db
from hermes_cli.kanban_db_boards import list_boards
from hermes_cli.kanban_db_dispatch import _process_fingerprint, _worker_alive
from hermes_cli.gateway_migrate import _home_env
from hermes_cli.version_info import get_code_identity

TRANSFER_INTENT = "PRAXIS_DISPATCHER_TRANSFER_INTENT"


def fingerprint(*values):
    return sha256(json.dumps(values, separators=(",", ":")).encode()).hexdigest()


def physical(path, directory=False):
    path = Path(path)
    if path.resolve(strict=True) != path or (path.is_dir() if directory else path.is_file()) is not True:
        raise ValueError("The exact local path is unavailable.")
    return path


def file_identity(path):
    stat = path.stat()
    if not stat.st_ino:
        raise ValueError("The local file identity is unavailable.")
    return [str(path), stat.st_dev, stat.st_ino]


def prepared_board_family(home):
    if physical(kanban_db.kanban_home(), True) != home or os.environ.get("HERMES_KANBAN_DB"):
        raise ValueError("The physical Kanban family could not be verified.")
    claims = {"active": 0, "queued": 0, "uncertain": 0}
    family = []
    statuses = tuple(sorted(kanban_db.VALID_STATUSES))
    for board in list_boards(include_archived=True):
        slug = board["slug"]
        path = physical(kanban_db.kanban_db_path(slug))
        if not path.is_relative_to(home):
            raise ValueError("Kanban board ownership could not be verified.")
        identity = file_identity(path)
        # Match the native dispatcher's whole board family. A locked or unsupported schema is
        # unavailable rather than a zero count. No task rows or runtime details leave this helper.
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=1.5)) as db:
            db.row_factory = sqlite3.Row
            db.execute("BEGIN")
            claims["active"] += db.execute(
                "SELECT count(*) FROM task_runs WHERE status = 'running' OR (ended_at IS NULL AND claim_lock IS NOT NULL)"
            ).fetchone()[0]
            if not board.get("archived"):
                claims["queued"] += db.execute(
                    "SELECT count(*) FROM tasks WHERE status IN ('todo','ready','scheduled')"
                ).fetchone()[0]
                for blocked in db.execute("SELECT id FROM tasks WHERE status = 'blocked'"):
                    if kanban_db._parents_satisfied(db, blocked["id"]) and not kanban_db._has_sticky_block(db, blocked["id"]):
                        claims["uncertain"] += 1
            claims["uncertain"] += db.execute(
                "SELECT count(*) FROM tasks WHERE status = 'running' OR claim_lock IS NOT NULL "
                "OR claim_expires IS NOT NULL OR current_run_id IS NOT NULL OR status NOT IN (" +
                ",".join("?" for _ in statuses) + ")", statuses
            ).fetchone()[0]
            for pid, started in db.execute("SELECT DISTINCT worker_pid, worker_started_at FROM task_runs WHERE worker_pid IS NOT NULL"):
                if _worker_alive(pid, started):
                    claims["active"] += 1
                elif psutil.pid_exists(pid) and _process_fingerprint(pid) is None:
                    claims["uncertain"] += 1
        if file_identity(physical(path)) != identity:
            raise ValueError("The physical Kanban board changed.")
        family.append([slug, identity])
    if not family:
        raise ValueError("No current physical Kanban board is available.")
    return fingerprint(str(home), family), claims


def pause_intent(profile):
    path = profile / "ESTOP"
    if not os.path.lexists(path):
        return None
    physical(path)
    if path.stat().st_size <= 256:
        try:
            reason = json.loads(path.read_text(encoding="utf-8")).get("reason")
            if isinstance(reason, str) and re.fullmatch(r"praxis-dispatcher-transfer:[a-f0-9]{64}", reason):
                return reason.split(":", 1)[1]
        except (AttributeError, ValueError):
            pass
    return "external"


def owner_observation(home, name, board_home, lock, expected, port):
    profile = physical(home / "profiles" / name, True)
    if os.path.lexists(home / "ESTOP"):
        raise ValueError("An existing fleet-wide pause is active.")
    release = get_code_identity()
    if not release.get("sha") or release.get("version") != "0.23.5":
        raise ValueError("The native dispatcher release is unavailable.")
    binding = fingerprint(str(profile), release["sha"])
    with _home_env(profile):
        from hermes_cli.config import load_config
        config = load_config()
        dispatch = config.get("kanban", {}).get("dispatch_in_gateway", True)
        if (type(dispatch) is not bool or config.get("gateway", {}).get("standalone") is not True or
                config.get("kanban", {}).get("auto_decompose") is not False):
            raise ValueError("The managed standalone profile cannot be verified.")
        paused = pause_intent(profile)
        pid_file = profile / "gateway.pid"
        live = get_running_pid_identity_strict(pid_file)
        identity = identify_gateway(profile)
        if live is None and identity is None and expected and expected["binding"] == binding and paused:
            return {"binding": binding, "incarnation": expected["incarnation"], "state": "stopped",
                    "idle": True, "dispatch": dispatch, "pause": paused}, False, None
        if not identity or not live:
            raise ValueError("The managed native gateway is unavailable.")
        pid, started = live
        if (identity.get("pid") != pid or identity.get("state") != "ready" or
                not identity.get("instance_id") or physical(identity.get("hermes_home", ""), True) != profile or
                identity.get("code_sha") != release["sha"] or identity.get("code_version") != release["version"]):
            raise ValueError("The exact native gateway receipt is unavailable.")
        served = {physical(item["home"], True) for item in identity.get("served_profiles", [])}
        if served != {profile}:
            raise ValueError("The gateway also serves a different profile.")
        work = query_gateway_control(profile, "active-work", params={})
        if not work or work.get("pid") != pid or type(work.get("active_agents")) is not int or work["active_agents"] < 0:
            raise ValueError("The native gateway could not report its active work.")
        process = psutil.Process(pid)
        gateway_env = process.environ()
        if (gateway_env.get("API_SERVER_PORT") != str(port) or
                process.create_time() != started or physical(gateway_env.get("HERMES_KANBAN_HOME", ""), True) != board_home
                or gateway_env.get("HERMES_KANBAN_DB")):
            raise ValueError("The gateway is bound to another Kanban home.")
        dispatcher = any(Path(item.path) == lock for item in process.open_files())
        if get_running_pid_identity_strict(pid_file) != live:
            raise ValueError("The exact native gateway changed during inspection.")
        result = {"binding": binding, "incarnation": fingerprint(pid, started, identity["instance_id"]),
                  "state": "ready", "idle": work["active_agents"] == 0, "dispatch": dispatch}
        if paused is not None:
            result["pause"] = paused
        started_for = gateway_env.get(TRANSFER_INTENT)
        if isinstance(started_for, str) and re.fullmatch(r"[a-f0-9]{64}", started_for):
            result["startIntent"] = started_for
        return result, dispatcher, live


def observe(request):
    home = physical(request["home"], True)
    board_home = physical(request["boardHome"], True)
    lock = physical(board_home / "kanban" / ".dispatcher.lock")
    names = request["profiles"]
    expected = request.get("originals", {})
    if names["manager"] == names["worker"]:
        return None
    board, claims = prepared_board_family(board_home)
    result = {"board": board, "claims": claims, "verifiedIdle": True}
    holders = []
    for role in ("manager", "worker"):
        name = names[role]
        if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", name) or len(name) > 64 or name == "default":
            return None
        owner, held, _ = owner_observation(home, name, board_home, lock, expected.get(role), request["ports"][role])
        result[role] = owner
        if held:
            holders.append(role)
    locked = _is_gateway_runtime_lock_active_strict(lock)
    if locked and len(holders) == 1:
        result["dispatcher"] = holders[0]
    elif not locked and not holders and result["manager"]["state"] == "stopped":
        result["dispatcher"] = "none"
    else:
        result["dispatcher"] = "unknown"
    return result


def run(request):
    state = observe(request)
    operation = request["operation"]
    if not state or operation == "observe":
        return state
    intent = request.get("intent")
    if not isinstance(intent, str) or not re.fullmatch(r"[a-f0-9]{64}", intent):
        return None
    role = request.get("role")
    if role not in ("manager", "worker") or state["board"] != request["board"] or state["dispatcher"] != request["dispatcher"]:
        return None
    if operation == "stop-manager":
        # Only the independent Worker owns prepared dispatch during a Manager replacement.
        # Its current native incarnation and board remain held throughout the activation.
        if (role != "manager" or state["dispatcher"] != "worker" or state["worker"].get("pause")
                or state["worker"]["incarnation"] != request["dispatcherIncarnation"] or
                state["manager"]["dispatch"] or not state["worker"]["dispatch"] or
                state["manager"].get("pause") != intent or not state["manager"]["idle"]):
            return None
    elif operation == "stop":
        if (any(state["claims"].values()) or
                any(state[key].get("pause") != intent or not state[key]["idle"] for key in ("manager", "worker"))):
            return None
    else:
        return None
    owner = state[role]
    original = request["originals"][role]
    if owner["state"] != "ready" or any(owner[key] != original[key] for key in ("binding", "incarnation")):
        return None
    home = physical(request["home"], True)
    profile = physical(home / "profiles" / request["profiles"][role], True)
    with _home_env(profile):
        current, _, live = owner_observation(home, request["profiles"][role],
                                             physical(request["boardHome"], True),
                                             physical(Path(request["boardHome"]) / "kanban" / ".dispatcher.lock"), original,
                                             request["ports"][role])
        if current != owner or not live:
            return None
        # A Windows planned stop drains this exact gateway. It never escalates to killing
        # a process or shutting down other gateways.
        from hermes_cli.gateway_windows import _drain_gateway_pid
        return _drain_gateway_pid(live[0], 12)


if __name__ == "__main__":
    try:
        if os.name != "nt":
            raise ValueError("The exact gateway is unqualified on this platform.")
        with redirect_stdout(io.StringIO()):
            result = run(json.load(sys.stdin))
    except (Exception, SystemExit):
        result = None
    print(json.dumps(result, separators=(",", ":")))
