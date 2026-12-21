"""Confirm absence without stopping, replacing, parking or unparking a gateway."""

from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import sys


def absent(home, status, identify, parked):
    if not home.is_absolute() or home.resolve(strict=True) != home or not home.is_dir():
        return False
    for name in ("ESTOP", ".praxis-manager-serving", "gateway.pid", "gateway.lock"):
        path = home / name
        try:
            info = path.lstat()
        except FileNotFoundError:
            continue
        if name in ("ESTOP", ".praxis-manager-serving"):
            return False
        if not path.is_file() or path.resolve(strict=True) != path or info.st_nlink != 1:
            return False
    return (not parked(home) and status(home / "gateway.pid") is None
            and identify(home) is None and status(home / "gateway.pid") is None)


if __name__ == "__main__":
    try:
        with redirect_stdout(io.StringIO()):
            from gateway.control_socket import identify_gateway
            from gateway.status import get_running_pid_identity_strict
            from hermes_cli.profiles import profile_is_parked

            verified = absent(Path(json.load(sys.stdin)["home"]), get_running_pid_identity_strict,
                              identify_gateway, profile_is_parked)
    except Exception:
        verified = False
    print(json.dumps(verified))
