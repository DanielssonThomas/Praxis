"""Report only the config identity and capability used for a named Kanban worker."""
from contextlib import redirect_stdout
import json
from pathlib import Path
import re
import sys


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
    if "file" not in (_resolve_worker_cli_toolsets(str(selected)) or []):
        return None
    with _worker_profile_scope(str(selected)):
        model = load_config().get("model")
    if not isinstance(model, dict):
        return None
    provider, name = model.get("provider"), model.get("default")
    if not isinstance(provider, str) or not re.fullmatch(r"[a-zA-Z0-9_.-]{1,80}", provider):
        return None
    if provider.lower() in {"auto", "none"} or not isinstance(name, str) or not re.fullmatch(r"[a-zA-Z0-9_.:/ -]{1,160}", name):
        return None
    return {"provider": provider, "model": name}


with redirect_stdout(sys.stderr):
    try:
        result = qualified(json.load(sys.stdin))
    except Exception:
        result = None
print(json.dumps(result))
