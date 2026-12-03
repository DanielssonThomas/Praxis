"""Trusted local adapter for a previously admitted descriptor. No generic fallback."""
from contextlib import redirect_stdout
import hashlib
from importlib.util import find_spec
import json
from pathlib import Path
import sys

REVISION = 'a428f5344f777ccafe389c79d5b09384abef1437'
SOURCES = {
    'kanban_db.py': '6d5a61861a837b0ba4a7e54a401b1c24e5101eaac9dbd91809fc94e2ba92e1a4',
    'kanban_db_connect.py': 'd5ca3ae950197cfdb7f6f0ab71623b7c01e8d1c8c92efaab94e0ed629db2d855',
    'kanban_db_dispatch.py': 'd85172a0351687c2fb2b634deadd12b651e459e54ef0849cb5faa5867aed5eec',
}


def invoke():
    spec = find_spec('hermes_cli')  # Top-level lookup without importing an unqualified runtime.
    if not spec or not spec.origin:
        return {'unavailable': 'Conditional Hermes owner is not available'}
    directory = Path(spec.origin).resolve().parent
    if (sys.platform != 'win32' or directory.parent.name != 'hermes-agent-' + REVISION or
            any(not (directory/name).is_file() or hashlib.sha256((directory/name).read_bytes()).hexdigest() != pin
                for name, pin in SOURCES.items())):
        return {'unavailable': 'Unqualified Hermes revision or conditional owner source'}
    from hermes_cli import kanban_db as owner
    from hermes_cli.kanban_db_connect import connect_closing
    if sys.argv[1:] == ['--capability']:
        return {'capability': 'conditional-triage-v1', 'revision': REVISION, 'ownerSha256': SOURCES['kanban_db.py']}
    data = sys.stdin.buffer.read(131073)
    if len(data) > 131072 or sys.argv[1:]:
        return {'denied': 'descriptor'}
    try:
        request = json.loads(data)
    except (ValueError, RecursionError):
        return {'denied': 'descriptor'}
    invalid = owner.validate_triage_admission(request)
    if invalid:
        return invalid
    board = owner.kanban_db_path().resolve(strict=True)
    if str(board) != request['scope']['board']:
        return {'denied': 'board'}
    with connect_closing(db_path=board) as conn:
        try:
            return owner.resume_admitted_triage(conn, request)
        except Exception:
            return {'uncertain': 'Reconcile the same operation before another admission'}


if __name__ == '__main__':
    with redirect_stdout(sys.stderr):
        try:
            result = invoke()
        except ImportError:
            result = {'unavailable': 'Conditional Hermes owner is not available'}
        except Exception:
            result = {'unavailable': 'Qualified local board or owner unavailable'}
    print(json.dumps(result))
