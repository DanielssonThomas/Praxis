"""Trusted local adapter for a previously admitted descriptor. No generic fallback."""
from contextlib import ExitStack, redirect_stdout
import hashlib
import json
import os
from pathlib import Path
import sys

def verified_owner():
    source = Path(__file__).resolve().parent
    pin = json.loads((source / 'praxis-hermes-owner.json').read_text(encoding='utf-8-sig'))
    if sys.platform != 'win32' or source.name != 'hermes-agent-' + pin['upstreamRevision']:
        return None
    for name, checksum in pin['sourceSha256'].items():
        module = source / 'hermes_cli' / name
        if module.resolve(strict=True) != module or hashlib.sha256(module.read_bytes()).hexdigest() != checksum:
            return None
    sys.path.insert(0, str(source))
    return pin


def invoke():
    pin = verified_owner()
    if not pin:
        return {'unavailable': 'Unqualified Hermes revision or conditional owner source'}
    from hermes_cli import kanban_db as owner
    from hermes_cli.kanban_db_connect import connect_closing
    if sys.argv[1:] == ['--capability']:
        return {'capability': 'conditional-triage-v2', 'revision': pin['upstreamRevision'],
                'packageRevision': pin['packageRevision'], 'ownerSha256': pin['sourceSha256']['kanban_db.py']}
    data = sys.stdin.buffer.read(131073)
    if sys.argv[1:] == ['--checkout-identity']:
        from hermes_cli.praxis_owner_checkout import lock_checkout
        try:
            checkout = json.loads(data)
            if not isinstance(checkout, str) or len(checkout) > 32767 or len(data) > 131072:
                return {'unavailable': 'The physical checkout identity is unavailable'}
            with ExitStack() as handles:
                return {'checkoutIdentity': lock_checkout(checkout, handles)}
        except (OSError, ValueError, RecursionError):
            return {'unavailable': 'The physical checkout identity is unavailable'}
    if len(data) > 131072 or sys.argv[1:]:
        return {'denied': 'descriptor'}
    try:
        request = json.loads(data)
    except (ValueError, RecursionError):
        return {'denied': 'descriptor'}
    invalid = owner.validate_triage_admission(request)
    if invalid:
        return invalid
    board = owner.kanban_db_path(board=os.environ.get('HERMES_KANBAN_BOARD', 'default')).resolve(strict=True)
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
