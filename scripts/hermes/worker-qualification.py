"""Report only the config identity and capability used for a named Kanban worker."""
from contextlib import redirect_stdout
import json
import os
from pathlib import Path
import re
import subprocess
import sys


def local_git_terminal(toolsets):
    if "terminal" not in toolsets:
        return False
    from tools.terminal_tool import _session_scope

    if _session_scope().env_type != "local":
        return False
    binary = "git.exe" if os.name == "nt" else "git"
    for entry in os.get_exec_path():
        directory = Path(entry)
        if not directory.is_absolute():
            continue
        executable = directory / binary
        if not executable.is_file():
            continue
        try:
            probe = subprocess.run([str(executable.resolve(strict=True)), "--version"], check=True,
                                   capture_output=True, text=True, timeout=3)
            return bool(re.match(r"^git version [0-9]", probe.stdout))
        except (OSError, subprocess.SubprocessError):
            return False
    return False


def qualified(request):
    from hermes_cli.config import load_config
    from hermes_cli.kanban_db_dispatch import _resolve_worker_cli_toolsets, _worker_profile_scope
    from hermes_cli.profiles import resolve_profile_env

    if load_config().get("kanban", {}).get("dispatch_in_gateway", True) is not True:
        return None
    selected = Path(resolve_profile_env(request["name"]))
    expected = Path(request["profile"])
    if selected.resolve(strict=True) != expected or selected != expected:
        return None
    toolsets = _resolve_worker_cli_toolsets(str(selected)) or []
    if "file" not in toolsets:
        return None
    with _worker_profile_scope(str(selected)):
        model = load_config().get("model")
        try:
            terminal_git = local_git_terminal(toolsets)
        except Exception:
            terminal_git = False
    if not isinstance(model, dict):
        return None
    provider, name = model.get("provider"), model.get("default")
    if not isinstance(provider, str) or not re.fullmatch(r"[a-zA-Z0-9_.-]{1,80}", provider):
        return None
    if provider.lower() in {"auto", "none"} or not isinstance(name, str) or not re.fullmatch(r"[a-zA-Z0-9_.:/ -]{1,160}", name):
        return None
    return {"provider": provider, "model": name, "terminalGit": terminal_git}


with redirect_stdout(sys.stderr):
    try:
        result = qualified(json.load(sys.stdin))
    except Exception:
        result = None
print(json.dumps(result))
