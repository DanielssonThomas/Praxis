"""Trusted local adapter for a previously admitted descriptor. No generic fallback."""
from contextlib import ExitStack, redirect_stdout
import hashlib
from importlib.abc import Loader, MetaPathFinder
from importlib.util import spec_from_file_location
import json
import os
from pathlib import Path
import re
import sys


class ReviewedSourceLoader(Loader):
    def __init__(self, path, source):
        self.path = path
        self.source = source

    def create_module(self, spec):
        return None

    def exec_module(self, module):
        exec(compile(self.source, str(self.path), 'exec', dont_inherit=True), module.__dict__)


class ReviewedOwnerImports(MetaPathFinder):
    def __init__(self, sources):
        self.sources = sources

    def find_spec(self, fullname, path=None, target=None):
        source = self.sources.get(fullname)
        if source is not None:
            module_path, content = source
            return spec_from_file_location(fullname, module_path, loader=ReviewedSourceLoader(module_path, content))


def verified_owner():
    source = Path(__file__).resolve().parent
    pin = json.loads((source / 'praxis-hermes-owner.json').read_text(encoding='utf-8-sig'))
    if sys.platform != 'win32' or source.name != 'hermes-agent-' + pin['upstreamRevision']:
        return None
    sources = {}
    for name, checksum in pin['sourceSha256'].items():
        module = source / 'hermes_cli' / name
        qualified_name = 'hermes_cli.' + module.stem
        if qualified_name in sys.modules or module.resolve(strict=True) != module:
            return None
        content = module.read_bytes()
        if hashlib.sha256(content).hexdigest() != checksum:
            return None
        sources[qualified_name] = (module, content)
    # Execute the verified bytes directly. -B disables bytecode writes only.
    sys.meta_path.insert(0, ReviewedOwnerImports(sources))
    sys.path.insert(0, str(source))
    return pin


def invoke():
    pin = verified_owner()
    if not pin:
        return {'unavailable': 'Unqualified Hermes revision or conditional owner source'}
    from hermes_cli import kanban_db as owner
    from hermes_cli.kanban_db_connect import connect_closing
    args = sys.argv[1:]
    capabilities = {('--capability',): 'conditional-triage-v3',
                    ('--prepared-capability',): 'conditional-prepared-adoption-v1',
                    ('--archive-capability',): 'conditional-settled-archive-v1',
                    ('--message-capability',): 'conditional-worker-message-v1',
                    ('--stop-capability',): 'conditional-worker-stop-v1'}
    archive = args in (['--archive-capability'], ['--archive-settled'])
    if archive:
        from hermes_cli.praxis_owner_archive import archive_reviewed_run, validate_archive_admission
    message = args in (['--message-capability'], ['--append-message'])
    if message:
        from hermes_cli.praxis_owner_message import append_reviewed_message, validate_message_admission
    stop = args in (['--stop-capability'], ['--stop-scope'], ['--request-stop'], ['--observe-stop'])
    if stop:
        from hermes_cli.praxis_owner_stop import validate_stop_admission
        from hermes_cli.praxis_owner_stop_control import apply_reviewed_stop, observe_reviewed_stop, reviewed_stop_scope
    if tuple(args) in capabilities:
        capability = capabilities[tuple(args)]
        return {'capability': capability, 'revision': pin['upstreamRevision'],
                'packageRevision': pin['packageRevision'], 'ownerSha256': pin['sourceSha256']['kanban_db.py']}
    data = sys.stdin.buffer.read(131073)
    if args == ['--checkout-identity']:
        from hermes_cli.praxis_owner_checkout import lock_checkout
        try:
            checkout = json.loads(data)
            if not isinstance(checkout, str) or len(checkout) > 32767 or len(data) > 131072:
                return {'unavailable': 'The physical checkout identity is unavailable'}
            with ExitStack() as handles:
                return {'checkoutIdentity': lock_checkout(checkout, handles)}
        except (OSError, ValueError, RecursionError):
            return {'unavailable': 'The physical checkout identity is unavailable'}
    if len(data) > 131072 or (not stop and args not in ([], ['--adopt-prepared'], ['--archive-settled'], ['--append-message'])):
        return {'denied': 'descriptor'}
    try:
        request = json.loads(data)
    except (ValueError, RecursionError):
        return {'denied': 'descriptor'}
    board_name = os.environ.get('HERMES_KANBAN_BOARD', 'default')
    if stop:
        if args == ['--stop-scope']:
            if (not isinstance(request, dict) or set(request) != {'card', 'run'}
                    or not isinstance(request['card'], str) or not re.fullmatch(r't_[a-f0-9]{8,64}', request['card'])
                    or type(request['run']) is not int or not 1 <= request['run'] <= (2 ** 53) - 1):
                return {'denied': 'descriptor'}
            with connect_closing(db_path=owner.kanban_db_path(board=board_name).resolve(strict=True)) as conn:
                return reviewed_stop_scope(conn, board_name, request['card'], request['run'])
        invalid = validate_stop_admission(request)
        if invalid:
            return invalid
        board = owner.kanban_db_path(board=board_name).resolve(strict=True)
        if str(board) != request['scope']['board']:
            return {'denied': 'board'}
        with connect_closing(db_path=board) as conn:
            if args == ['--observe-stop']:
                return observe_reviewed_stop(conn, board_name, request)
            import asyncio
            return asyncio.run(apply_reviewed_stop(conn, board_name, request))
    if archive:
        validate, apply = validate_archive_admission, archive_reviewed_run
    elif message:
        validate, apply = validate_message_admission, append_reviewed_message
    elif args:
        validate, apply = owner.validate_prepared_admission, owner.adopt_admitted_prepared_card
    else:
        validate, apply = owner.validate_triage_admission, owner.resume_admitted_triage
    invalid = validate(request)
    if invalid:
        return invalid
    board = owner.kanban_db_path(board=board_name).resolve(strict=True)
    if str(board) != request['scope']['board']:
        return {'denied': 'board'}
    with connect_closing(db_path=board) as conn:
        try:
            return apply(conn, request)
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
