"""Recover an idle Windows MCP listener under the managed native board fence."""

from contextlib import ExitStack, closing, contextmanager, redirect_stdout
from ctypes import WinDLL, byref, create_unicode_buffer, wintypes
import io
import json
import os
from pathlib import Path
import re
import runpy
import sqlite3
import sys
import time

import psutil


if os.name == "nt":
    kernel = WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.GetProcessTimes.argtypes = [wintypes.HANDLE, *([wintypes.LPFILETIME] * 4)]
    kernel.QueryFullProcessImageNameW.argtypes = [
        wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, wintypes.LPDWORD,
    ]
    kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel.WaitForSingleObject.restype = wintypes.DWORD
    kernel.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]


@contextmanager
def process_handle(pid, terminate=False):
    rights = 0x100000 | 0x1000  # SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION
    if terminate:
        rights |= 0x0001  # PROCESS_TERMINATE
    handle = kernel.OpenProcess(rights, False, pid)
    if not handle:
        raise ValueError("The exact MCP process is unavailable.")
    try:
        yield handle
    finally:
        kernel.CloseHandle(handle)


def birth_and_image(handle):
    times = [wintypes.FILETIME() for _ in range(4)]
    if not kernel.GetProcessTimes(handle, *(byref(value) for value in times)):
        raise ValueError("The MCP process birth is unavailable.")
    size = wintypes.DWORD(32768)
    image = create_unicode_buffer(size.value)
    if not kernel.QueryFullProcessImageNameW(handle, 0, image, byref(size)):
        raise ValueError("The MCP process image is unavailable.")
    birth = times[0].dwHighDateTime << 32 | times[0].dwLowDateTime
    return str(birth), Path(image.value)


def listener(port):
    matches = [item.pid for item in psutil.net_connections(kind="tcp4")
               if item.laddr and item.laddr.port == port and item.status == psutil.CONN_LISTEN]
    if len(matches) != 1 or not matches[0]:
        raise ValueError("There is no exact MCP listener.")
    return matches[0]


def physical(path, directory=False):
    path = Path(path)
    if path.resolve(strict=True) != path or (path.is_dir() if directory else path.is_file()) is not True:
        raise ValueError("The managed MCP path changed.")
    return path


def has_work_children(process):
    console = physical(Path(os.environ["SystemRoot"]) / "System32" / "conhost.exe")
    return any(physical(child.exe()) != console or child.children() for child in process.children())


def checked_owner(request, pid, handle):
    process = psutil.Process(pid)
    birth, image = birth_and_image(handle)
    if physical(image) != physical(request["node"]) or kernel.WaitForSingleObject(handle, 0) != 258:
        raise ValueError("The exact managed Node owner is unavailable.")
    argv = process.cmdline()
    if len(argv) not in (2, 3) or argv[2:] not in ([], ["--qualify-workers"]) or physical(argv[0]) != image:
        raise ValueError("The exact managed MCP entry is unavailable.")
    entry = physical(argv[1])
    if (entry.name != "managed-mcp.js" or entry.parent.name != "dist" or entry.parents[1].name != "app"
            or entry.parents[2].name != "host"):
        raise ValueError("The listener is outside a managed package.")
    setup = entry.parents[2] / "setup"
    runtime = setup / "desktop" / "setup-runtime.mjs"
    # A detached listener can still belong to the previous install during an upgrade.
    legacy_runtime = setup / "desktop-setup-runtime.mjs"
    physical(runtime if os.path.lexists(runtime) else legacy_runtime)
    env = process.environ()
    if any(env.get(name) != value for name, value in request["environment"].items()):
        raise ValueError("The MCP listener belongs to different local authority.")
    if request["key"] not in (env.get("PRAXIS_MANAGED_ACTIVATION_KEY"), env.get("PRAXIS_MANAGED_MCP_KEY")):
        raise ValueError("The process cannot corroborate the managed authority proof.")
    connections = process.net_connections(kind="tcp")
    local = [item for item in connections if item.laddr and item.status == psutil.CONN_LISTEN]
    if (len(local) != 1 or local[0].laddr.ip != "127.0.0.1" or local[0].laddr.port != request["port"]
            or listener(request["port"]) != pid):
        raise ValueError("The bound MCP listener changed.")
    # A connection that has received our FIN can remain visible after the response is closed.
    closing = {psutil.CONN_LISTEN, psutil.CONN_FIN_WAIT1, psutil.CONN_FIN_WAIT2, psutil.CONN_CLOSING,
               psutil.CONN_LAST_ACK, psutil.CONN_TIME_WAIT, psutil.CONN_CLOSE}
    busy = any(item.status not in closing for item in connections)
    return {"pid": pid, "birth": birth}, busy or has_work_children(process)


def idle_board(state):
    return (state and state["verifiedIdle"] and state["dispatcher"] in ("manager", "worker")
            and all(not state["claims"][key] for key in ("active", "queued", "uncertain"))
            and all(state[role]["state"] == "ready" and state[role]["idle"] and not state[role].get("pause")
                    for role in ("manager", "worker")))


def dedicated_board(native, manager_owner, request):
    board_home = physical(request["boardHome"], True)
    manager_home = physical(request["managerHome"], True)
    worker_home = physical(request["workerHome"], True)
    if manager_home != board_home or worker_home == manager_home:
        return None
    lock = physical(board_home / "kanban" / ".dispatcher.lock")
    family, claims, queues, _ = native["prepared_board_family"](board_home)
    manager = manager_owner["run"]({"operation": "observe", "home": str(manager_home), "profile": request["profiles"]["manager"]})
    if not manager or manager["state"] != "served" or not manager["idle"]:
        return None
    live = native["get_running_pid_identity_strict"](manager_home / "gateway.pid")
    if not live or listener(request["ports"]["manager"]) != live[0]:
        return None
    manager_process = psutil.Process(live[0])
    manager_env = manager_process.environ()
    gateway = native["identify_gateway"](manager_home)
    work = native["query_gateway_control"](manager_home, "active-work", params={})
    manager_binding = native["fingerprint"](live[0], live[1], gateway.get("instance_id")) if gateway else None
    if (manager_binding != manager["incarnation"] or not work or work.get("pid") != live[0] or work.get("active_agents") != 0
            or manager_process.create_time() != live[1] or physical(manager_env.get("HERMES_KANBAN_HOME", ""), True) != board_home
            or manager_env.get("HERMES_KANBAN_DB")):
        return None
    worker, worker_dispatches, worker_live = native["owner_observation"](
        worker_home, request["profiles"]["worker"], board_home, lock, None, request["ports"]["worker"],
        request.get("workerRuntime"), standalone=False,
    )
    if not worker_live or worker_live[0] == live[0] or listener(request["ports"]["worker"]) != worker_live[0]:
        return None
    manager_dispatches = any(Path(item.path) == lock for item in manager_process.open_files())
    if not native["_is_gateway_runtime_lock_active_strict"](lock) or manager_dispatches == worker_dispatches:
        return None
    return {"board": family, "claims": claims, "verifiedIdle": True, "queue": native["fingerprint"](queues),
            "dispatcher": "manager" if manager_dispatches else "worker", "manager": {**manager, "state": "ready"},
            "worker": worker}


def maintenance_boards(native, home):
    kanban = native["kanban_db"]
    active = {}
    entries = []
    for metadata in native["list_boards"](include_archived=True):
        slug = metadata["slug"]
        path = physical(kanban.kanban_db_path(slug))
        if not path.is_relative_to(home):
            raise ValueError("The native board is outside its managed home.")
        entries.append(path)
        if not metadata.get("archived"):
            active[slug] = path
    archive = kanban.boards_root() / "_archived"
    if os.path.lexists(archive):
        if not physical(archive, True).is_relative_to(home):
            raise ValueError("The archived boards are outside the managed home.")
        for directory in archive.iterdir():
            if len(entries) >= 64:
                raise ValueError("The native board family is too large to verify.")
            entries.append(physical(physical(directory, True) / "kanban.db"))
    identities = {path: native["file_identity"](path) for path in entries}
    if len(identities) != len(entries) or len({tuple(value[1:]) for value in identities.values()}) != len(entries):
        raise ValueError("The native board family contains aliases.")
    return active, identities


def open_maintenance_board(path, locks):
    for name in ("-wal", "-shm", "-journal"):
        sidecar = path.with_name(path.name + name)
        if os.path.lexists(sidecar):
            physical(sidecar)
    db = locks.enter_context(closing(sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=0)))
    db.row_factory = sqlite3.Row
    # Native tick locks exclude the dispatcher; the writer lock also excludes board commands and retries.
    db.execute("BEGIN IMMEDIATE")
    return db


def exact_exit(native, receipt):
    pid, started = receipt["pid"], receipt["started_at"]
    if type(pid) is not int or pid <= 0 or not re.fullmatch(r"[^|]{0,256}\|[0-9]+(?:\.[0-9]+)?", started):
        return False
    if not psutil.pid_exists(pid):
        return True
    observed = native["_process_fingerprint"](pid)
    return bool(observed and observed != started)


def ended_worker(native, db, card, candidate):
    adoption = candidate.get("adoption")
    idempotency_key = adoption["intakeKey"] if adoption else candidate["key"]
    # Ordinary Hermes create does not receive a branch. Reviewed adoption binds it in the receipt.
    branch = candidate["branch"] if adoption else None
    if (not isinstance(candidate["run"], str) or card["id"] != candidate["card"] or card["idempotency_key"] != idempotency_key
            or card["workspace_kind"] != "dir" or card["workspace_path"] != candidate["path"]
            or card["assignee"] != candidate["assignee"] or card["branch_name"] != branch
            or card["status"] not in ("blocked", "triage", "todo")
            or any(card[field] is not None for field in ("current_run_id", "claim_lock", "claim_expires", "worker_pid"))):
        return False
    return settled_attempts(native, db, card["id"], candidate["run"])


def settled_attempts(native, db, card_id, expected_run=None):
    runs = db.execute("SELECT id,status,outcome,started_at,ended_at,claim_lock,worker_pid,worker_started_at "
                      "FROM task_runs WHERE task_id=? ORDER BY id DESC LIMIT 65", (card_id,)).fetchall()
    if not runs or len(runs) > 64 or (expected_run is not None and str(runs[0]["id"]) != expected_run):
        return False
    if (runs[0]["status"], runs[0]["outcome"]) not in (("blocked", "blocked"), ("blocked", "interrupted"), ("crashed", "crashed")):
        return False
    host = native["kanban_db"]._host_prefix()
    for run in runs:
        lock = run["claim_lock"]
        if (run["status"] == "running" or type(run["started_at"]) is not int or type(run["ended_at"]) is not int
                or not 0 < run["started_at"] <= run["ended_at"] or not lock or not lock.startswith(host)):
            return False
        receipts = {}
        for event in db.execute("SELECT kind,CASE WHEN length(payload)<=16384 THEN payload END "
                                "FROM task_events WHERE task_id=? AND run_id=? "
                                "AND kind IN ('claimed','spawned','worker_bound','worker_result','worker_registered') LIMIT 6",
                                (card_id, run["id"])):
            if event[0] in receipts:
                return False
            receipts[event[0]] = json.loads(event[1])
        if not {"claimed", "spawned", "worker_bound", "worker_result"}.issubset(receipts):
            return False
        claim, launcher = receipts["claimed"], receipts["spawned"]
        worker, result = receipts["worker_bound"], receipts["worker_result"]
        owners = [worker, launcher]
        if "worker_registered" in receipts:
            owners.append(receipts["worker_registered"])
        if (claim["run_id"] != run["id"] or claim["lock"] != lock or worker["claim_lock"] != lock or result["claim_lock"] != lock
                or worker["pid"] != result["pid"] or type(result["exit_code"]) is not int
                or (run["worker_pid"] is not None and not any(run["worker_pid"] == owner["pid"] and
                    run["worker_started_at"] == owner["started_at"] for owner in owners))
                or len({(owner["pid"], owner["started_at"]) for owner in owners}) != len({owner["pid"] for owner in owners})
                or not all(exact_exit(native, owner) for owner in owners)):
            return False
    return True


def graph_receipt(db, card, kind):
    rows = db.execute("SELECT run_id,CASE WHEN length(payload)<=16384 THEN payload END FROM task_events "
                      "WHERE task_id=? AND kind=? LIMIT 2", (card, kind)).fetchall()
    if len(rows) == 1 and rows[0][0] is None and rows[0][1] is not None:
        value = json.loads(rows[0][1])
        if isinstance(value, dict):
            return value
    return {}


def decomposition_graph(db, root):
    # Hermes writes these receipts and the inverted dependency edges in one transaction.
    # The prepared root waits for its generated children, which can inherit a dir checkout.
    children = graph_receipt(db, root, "decomposed").get("child_ids")
    if (not isinstance(children, list) or not 1 <= len(children) <= 64
            or any(not isinstance(card, str) or not re.fullmatch(r"t_[a-f0-9]{8,64}", card) for card in children)
            or len(set(children)) != len(children) or root in children):
        return
    parents = [row[0] for row in db.execute("SELECT t.id FROM task_links AS l LEFT JOIN tasks AS t ON t.id=l.parent_id "
                                          "WHERE l.child_id=? LIMIT 65", (root,))]
    if len(parents) != len(children) or set(parents) != set(children):
        return
    graph = {}
    for card in children:
        if graph_receipt(db, card, "created").get("from_decompose_of") != root:
            return
        links = [row[0] for row in db.execute("SELECT parent_id FROM task_links WHERE child_id=? LIMIT 65", (card,))]
        if len(links) != len(set(links)) or any(parent not in children or parent == card for parent in links):
            return
        link_receipts = []
        for run, payload in db.execute("SELECT run_id,CASE WHEN length(payload)<=16384 THEN payload END FROM task_events "
                                       "WHERE task_id=? AND kind='linked' LIMIT 65", (card,)):
            if run is not None or payload is None:
                return
            value = json.loads(payload)
            if not isinstance(value, dict) or value.get("child") != card or value.get("parent") not in links:
                return
            link_receipts.append(value["parent"])
        if len(link_receipts) != len(links) or set(link_receipts) != set(links):
            return
        graph[card] = set(links)
    pending = set(graph)
    while pending:
        leaves = {card for card in pending if not graph[card] & pending}
        if not leaves:
            return
        pending -= leaves
    return graph


def never_started_dependency(native, db, card):
    if native["kanban_db"]._parents_satisfied(db, card):
        return False
    # Native comments only record a note. Execution, claim or control events, including orphaned
    # events without a task_run row, are outside this closed set of runless observations.
    return (not db.execute("SELECT 1 FROM task_runs WHERE task_id=? LIMIT 1", (card,)).fetchone()
            and not db.execute("SELECT 1 FROM task_events WHERE task_id=? AND (run_id IS NOT NULL OR kind IS NULL "
                               "OR kind NOT IN ('created','linked','commented')) LIMIT 1", (card,)).fetchone()
            and bool(db.execute("SELECT 1 FROM tasks WHERE id=? AND started_at IS NULL AND completed_at IS NULL "
                                "AND worker_started_at IS NULL AND last_heartbeat_at IS NULL AND session_id IS NULL "
                                "AND last_failure_error IS NULL AND result IS NULL AND consecutive_failures=0 "
                                "AND block_kind IS NULL AND block_recurrences=0", (card,)).fetchone()))


def settled_decomposition_child(native, db, child, operation, graph, owned):
    card = child["id"]
    if (card not in graph or card in owned or child["idempotency_key"] is not None or child["branch_name"] is not None
            or child["workspace_kind"] != "dir" or child["workspace_path"] != operation["path"] or child["assignee"] != operation["assignee"]
            or any(child[field] is not None for field in ("current_run_id", "claim_lock", "claim_expires", "worker_pid"))
            or db.execute("SELECT 1 FROM task_events WHERE kind='admitted_prepared_adoption' "
                          "AND (task_id=? OR json_extract(payload,'$.card')=?) LIMIT 1", (card, card)).fetchone()):
        return False
    if child["status"] == "todo":
        return never_started_dependency(native, db, card)
    return bool(child["status"] == "blocked" and native["kanban_db"]._has_sticky_block(db, card) and settled_attempts(native, db, card))


def historical_decomposition(native, db, root, children, operation, owned):
    if (operation.get("adoption") or root["status"] != "todo" or not isinstance(owned, list) or len(owned) > 20_000
            or any(not isinstance(card, str) or not re.fullmatch(r"t_[a-f0-9]{8,64}", card) for card in owned)
            or root["id"] not in owned):
        return False
    graph = decomposition_graph(db, root["id"])
    return bool(graph and all(settled_decomposition_child(native, db, child, operation, graph, owned) for child in children))


def adoption_matches(rows, selected, operation):
    adoption = operation.get("adoption")
    if adoption is None:
        return not rows
    if (operation["kind"] != "ended-worker" or len(rows) != 1 or adoption["operation"] != operation["key"]
            or not all(re.fullmatch(r"[a-f0-9]{64}", adoption[field]) for field in ("digest", "approval"))
            or not re.fullmatch(r"intake_[a-f0-9-]{36}", adoption["intakeKey"])):
        return False
    path, row = rows[0]
    if path != selected or row["task_id"] != operation["card"] or row["run_id"] is not None:
        return False
    receipt = json.loads(row["payload"])
    return (receipt.pop("released", None) in ("ready", "todo") and receipt == {
        **adoption, "card": operation["card"], "branch": operation["branch"], "preparedKey": operation["key"],
    })


def corroborate_operations(native, request, operations, native_paths, locks):
    home = physical(request["board"]["boardHome"], True)
    environment = request["environment"]
    if home != physical(environment["PRAXIS_KANBAN_HERMES_HOME"], True):
        return False
    active, identities = maintenance_boards(native, home)
    selected = active.get(environment["PRAXIS_KANBAN_BOARD"])
    if not selected or set(active.values()) != set(native_paths) or len(identities) > 64:
        return False
    databases = {path: open_maintenance_board(path, locks) for path in sorted(identities)}
    if maintenance_boards(native, home) != (active, identities):
        return False
    seen = set()
    for operation in operations:
        key, path, branch = (operation[field] for field in ("key", "path", "branch"))
        if (not re.fullmatch(r"worker_[a-f0-9]{64}", key) or key in seen or branch != "praxis/worker/" + key[7:]
                or not Path(path).is_absolute() or Path(path).name != key):
            return False
        seen.add(key)
        matches, adoptions = [], []
        intake_key = operation.get("adoption", {}).get("intakeKey")
        for database_path, db in databases.items():
            matches.extend((database_path, card) for card in db.execute(
                "SELECT id,idempotency_key,workspace_kind,workspace_path,assignee,branch_name,status,current_run_id,"
                "claim_lock,claim_expires,worker_pid FROM tasks WHERE id=? OR idempotency_key IN (?,?) "
                "OR workspace_path=? COLLATE NOCASE OR branch_name=? COLLATE NOCASE LIMIT 66",
                (operation.get("card"), key, intake_key, path, branch)))
            adoptions.extend((database_path, event) for event in db.execute(
                "SELECT task_id,run_id,CASE WHEN length(payload)<=16384 THEN payload END AS payload FROM task_events "
                "WHERE kind='admitted_prepared_adoption' AND (task_id=? OR "
                "CASE WHEN coalesce(json_valid(payload),0)=0 THEN 1 ELSE json_extract(payload,'$.preparedKey')=? OR "
                "json_extract(payload,'$.operation')=? OR json_extract(payload,'$.branch')=? OR "
                "json_extract(payload,'$.intakeKey')=? OR json_extract(payload,'$.checkout')=? COLLATE NOCASE END) LIMIT 2",
                (operation.get("card"), key, key, branch, intake_key, path)))
            if len(matches) > 65 or len(adoptions) > 1:
                return False
        if not adoption_matches(adoptions, selected, operation):
            return False
        if operation["kind"] == "pre-submit":
            pid = operation["ownerPid"]
            if matches or type(pid) is not int or pid <= 0 or psutil.pid_exists(pid):
                return False
        elif operation["kind"] == "ended-worker":
            exact = [card for path, card in matches if path == selected and card["id"] == operation["card"]]
            if len(exact) != 1 or not ended_worker(native, databases[selected], exact[0], operation):
                return False
            if len(matches) > 1:
                if any(path != selected for path, _ in matches):
                    return False
                children = [card for _, card in matches if card["id"] != operation["card"]]
                if not historical_decomposition(native, databases[selected], exact[0], children, operation,
                                                request.get("independentlyOwnedCards")):
                    return False
        else:
            return False
    if maintenance_boards(native, home) == (active, identities):
        return active, identities


def retire(request):
    native = runpy.run_path(str(Path(__file__).with_name("dispatcher-transfer.py")))
    board_request = request["board"]
    if "workerHome" in board_request:
        manager_owner = runpy.run_path(str(Path(__file__).with_name("manager-owner.py")))
        observe_board = lambda: dedicated_board(native, manager_owner, board_request)
    else:
        observe_board = lambda: native["observe"](board_request)
    original = observe_board()
    runtime = board_request.get("workerRuntime")
    if not idle_board(original) or (runtime and original["worker"].get("runtime") != runtime["identity"]):
        return False
    family, _, _, paths = native["prepared_board_family"](physical(board_request["boardHome"], True))
    if family != original["board"] or not paths:
        return False
    operations = request.get("operations", [])
    count = request.get("operationCount")
    if not isinstance(operations, list) or type(count) is not int or count != len(operations):
        return False
    deadline = time.monotonic() + 8
    with ExitStack() as locks:
        for path in sorted(paths):
            locks.enter_context(native["exact_tick_lock"](path))
        scope = corroborate_operations(native, request, operations, paths, locks) if operations else None
        if operations and not scope:
            return False
        if observe_board() != original:
            return False
        pid = request["expected"]["pid"]
        with process_handle(pid, terminate=True) as handle:
            owner, busy = checked_owner(request, pid, handle)
            if owner != request["expected"] or busy or time.monotonic() > deadline:
                return False
            if scope and maintenance_boards(native, physical(board_request["boardHome"], True)) != scope:
                return False
            # Keep the verified kernel handle across termination so PID reuse cannot redirect it.
            if not kernel.TerminateProcess(handle, 0) or kernel.WaitForSingleObject(handle, 3000) != 0:
                return False
        return observe_board() == original and (not scope or maintenance_boards(native, physical(board_request["boardHome"], True)) == scope)


def run(request):
    if request["operation"] == "observe":
        pid = listener(request["port"])
        with process_handle(pid) as handle:
            owner, busy = checked_owner(request, pid, handle)
            return None if busy else owner
    if request["operation"] == "retire":
        return retire(request)
    return None


if __name__ == "__main__":
    try:
        if os.name != "nt":
            raise ValueError("Windows process ownership is unavailable.")
        with redirect_stdout(io.StringIO()):
            raw = sys.stdin.buffer.read(4 * 1024 * 1024 + 1)
            if len(raw) > 4 * 1024 * 1024:
                raise ValueError("The complete maintenance request is too large.")
            result = run(json.loads(raw))
    except (Exception, SystemExit):
        result = None
    print(json.dumps(result, separators=(",", ":")))
