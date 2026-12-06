"""Recover an idle Windows MCP listener under the managed native board fence."""

from contextlib import ExitStack, contextmanager, redirect_stdout
from ctypes import WinDLL, byref, create_unicode_buffer, wintypes
import io
import json
import os
from pathlib import Path
import runpy
import sys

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
    physical(entry.parents[2] / "setup" / "desktop-setup-runtime.mjs")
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


def retire(request):
    native = runpy.run_path(str(Path(__file__).with_name("hermes-dispatcher-transfer.py")))
    board_request = request["board"]
    if "workerHome" in board_request:
        manager_owner = runpy.run_path(str(Path(__file__).with_name("hermes-manager-owner.py")))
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
    with ExitStack() as locks:
        for path in sorted(paths):
            locks.enter_context(native["exact_tick_lock"](path))
        if observe_board() != original:
            return False
        pid = request["expected"]["pid"]
        with process_handle(pid, terminate=True) as handle:
            owner, busy = checked_owner(request, pid, handle)
            if owner != request["expected"] or busy:
                return False
            # Keep the verified kernel handle across termination so PID reuse cannot redirect it.
            if not kernel.TerminateProcess(handle, 0) or kernel.WaitForSingleObject(handle, 3000) != 0:
                return False
        return observe_board() == original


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
            result = run(json.load(sys.stdin))
    except (Exception, SystemExit):
        result = None
    print(json.dumps(result, separators=(",", ":")))
