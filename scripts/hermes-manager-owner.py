"""Read and act on the exact native owner of a managed secondary Manager."""

from contextlib import redirect_stdout
from hashlib import sha256
import io
import json
import os
from pathlib import Path
import re
import sys

from gateway.control_socket import identify_gateway, query_gateway_control, request_unserve_profile, request_serve_profile_hot
from gateway.status import get_running_pid_identity_strict, _is_gateway_runtime_lock_active_strict
from hermes_cli.config import load_config
from hermes_cli.gateway_migrate import _home_env
from hermes_cli.profiles import parked_marker_path, profile_is_parked, profiles_to_serve
from hermes_cli.version_info import get_code_identity


def fingerprint(*values):
    return sha256(json.dumps(values, separators=(",", ":")).encode()).hexdigest()


def observe(home, name, profile, intent):
    pid_file = home / "gateway.pid"
    live = get_running_pid_identity_strict(pid_file)
    if not live:
        return None
    pid, started = live
    identity = identify_gateway(home)
    release = get_code_identity()
    if not identity or identity.get("pid") != pid or identity.get("profile") != "default":
        return None
    if (identity.get("state") != "ready" or not identity.get("instance_id")
            or Path(identity.get("hermes_home", "")).resolve(strict=True) != home
            or not release.get("sha") or identity.get("code_sha") != release["sha"]
            or identity.get("code_version") != release.get("version")):
        return None
    config = load_config()
    if config.get("kanban", {}).get("dispatch_in_gateway", True) is not True:
        return None
    installed = dict(profiles_to_serve(True, include_parked=True))
    if name not in installed or installed[name].resolve(strict=True) != profile:
        return None
    served = {Path(item["home"]).resolve(strict=True) for item in identity.get("served_profiles", [])}
    if home not in served:
        return None
    parked = profile_is_parked(profile)
    if parked and profile not in served and not _is_gateway_runtime_lock_active_strict(profile / "gateway.lock"):
        marker = parked_marker_path(profile)
        if intent and (marker.is_symlink() or marker.stat().st_size != len(intent) or marker.read_text(encoding="utf-8") != intent):
            return None
        state = "parked"
    elif not parked and profile in served:
        state = "served"
    else:
        return None
    work = query_gateway_control(home, "active-work", params={"profile": name})
    if (not work or work.get("pid") != pid or work.get("profile") != name
            or type(work.get("active_agents")) is not int or work["active_agents"] < 0
            or get_running_pid_identity_strict(pid_file) != live):
        return None
    return {"binding": fingerprint(str(home), str(profile), release["sha"]),
            "incarnation": fingerprint(pid, started, identity["instance_id"]),
            "state": state, "idle": work["active_agents"] == 0}


def run(request):
    name = request["profile"]
    if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", name) or len(name) > 64 or name == "default":
        return None
    home = Path(request["home"]).resolve(strict=True)
    profile = (home / "profiles" / name).resolve(strict=True)
    if profile != home / "profiles" / name:
        return None
    intent = request.get("intent")
    if intent is not None and not re.fullmatch(r"[a-f0-9]{64}", intent):
        return None
    with _home_env(home):
        actual = observe(home, name, profile, intent)
        operation = request["operation"]
        if operation == "observe" or not actual:
            return actual
        expected = request["owner"]
        if not intent or any(actual[key] != expected.get(key) for key in ("binding", "incarnation")):
            return None
        marker = parked_marker_path(profile)
        if operation == "park" and actual["state"] == "served" and actual["idle"]:
            # Hermes keeps this profile out of periodic rescans while the marker exists.
            # The contents identify this handoff so another operator's park is never adopted.
            with marker.open("x", encoding="utf-8") as handle:
                handle.write(intent)
                handle.flush()
                os.fsync(handle.fileno())
            request_unserve_profile(home, name)
        elif operation == "serve" and actual["state"] == "parked":
            marker.unlink()
            request_serve_profile_hot(home, name)
        else:
            return None
        return observe(home, name, profile, intent)


if __name__ == "__main__":
    try:
        with redirect_stdout(io.StringIO()):
            result = run(json.load(sys.stdin))
    except (Exception, SystemExit):
        result = None
    print(json.dumps(result, separators=(",", ":")))
