from hermes_cli.praxis_owner_checkout import lock_checkout as lock_triage_checkout


def validate_triage_admission(request):
    import re

    if not isinstance(request, dict) or set(request) != {'operation', 'scope', 'digest'}:
        return {'denied': 'descriptor'}
    operation, scope = request['operation'], request['scope']
    keys = {'board', 'card', 'prior', 'title', 'body', 'receiver', 'checkout', 'checkoutIdentity', 'reason', 'guidance'}
    if (not isinstance(operation, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,96}', operation)
            or not isinstance(scope, dict) or set(scope) not in (keys, keys | {'blockKind'})
            or type(scope['prior']) is not int or scope['prior'] < 1
            or any(not isinstance(scope[k], str) for k in keys - {'prior'})):
        return {'denied': 'descriptor'}
    if scope.get('blockKind', 'needs_input') not in ('needs_input', 'transient'):
        return {'denied': 'block-kind'}
    if not re.fullmatch('[a-f0-9]{16}:[a-f0-9]{32}', scope['checkoutIdentity']):
        return {'denied': 'checkout-identity'}
    if not isinstance(request['digest'], str) or not re.fullmatch('[a-f0-9]{64}', request['digest']):
        return {'denied': 'digest'}
    try:
        for key in keys - {'prior'}:
            scope[key].encode('utf-8', 'strict')
    except UnicodeError:
        return {'denied': 'descriptor'}
    guidance = scope['guidance']
    if not guidance.strip() or len(guidance.encode()) > 512 or not guidance.isprintable():
        return {'denied': 'guidance'}
    return None


def resume_admitted_triage(conn, request):
    """Consume one trusted local admission; never claim, spawn, or promote a task."""
    import hashlib
    import json
    import time
    from psutil import pid_exists
    from contextlib import ExitStack
    from pathlib import Path
    from hermes_cli.kanban_db import _append_event, _host_prefix, _insert_comment, redact_review_value, write_txn

    invalid = validate_triage_admission(request)
    if invalid:
        return invalid
    operation, scope = request['operation'], request['scope']
    guidance = scope['guidance']
    block_kind = scope.get('blockKind', 'needs_input')
    digest = hashlib.sha256(json.dumps(scope, sort_keys=True, ensure_ascii=False,
                                        separators=(',', ':')).encode()).hexdigest()
    card, prior = scope['card'], scope['prior']
    with ExitStack() as checkout_handles, write_txn(conn):
        if request['digest'] != digest:
            return {'denied': 'digest'}
        board = next(row[2] for row in conn.execute('PRAGMA database_list') if row[1] == 'main')
        if str(Path(board).resolve(strict=True)) != scope['board']:
            return {'denied': 'board'}
        old = conn.execute("SELECT payload FROM task_events WHERE kind='admitted_triage_release' "
                           "AND json_extract(payload,'$.operation')=?", (operation,)).fetchone()
        if old:
            receipt = json.loads(old[0])
            return receipt if receipt['digest'] == digest else {'denied': 'operation-conflict'}
        row = conn.execute('SELECT * FROM tasks WHERE id=?', (card,)).fetchone()
        if not row or row['status'] != 'triage' or any(row[k] is not None for k in (
                'claim_lock', 'claim_expires', 'worker_pid', 'current_run_id')):
            return {'denied': 'state'}
        if scope['receiver'] != row['assignee'] or not scope['receiver']:
            return {'denied': 'receiver'}
        if (row['title'], row['body']) != (scope['title'], scope['body']):
            return {'denied': 'scope'}
        if row['workspace_kind'] != 'dir' or scope['checkout'] != row['workspace_path']:
            return {'denied': 'checkout'}
        try:
            identity = lock_triage_checkout(scope['checkout'], checkout_handles)
        except (OSError, ValueError):
            return {'denied': 'checkout-unavailable'}
        if scope['checkoutIdentity'] != identity:
            return {'denied': 'checkout-identity'}
        run = conn.execute('SELECT * FROM task_runs WHERE task_id=? ORDER BY id DESC LIMIT 1', (card,)).fetchone()
        if (not run or run['id'] != prior or run['ended_at'] is None or run['status'] != 'blocked'
                or run['outcome'] != 'blocked' or conn.execute('SELECT 1 FROM task_runs WHERE task_id=? '
                'AND ended_at IS NULL', (card,)).fetchone()):
            return {'denied': 'prior'}
        # A terminal row may precede worker exit. Do not equate retained birth
        # evidence with liveness, or assume another host's PID is local.
        if not (run['claim_lock'] or '').startswith(_host_prefix()):
            return {'denied': 'prior-host'}
        pids = [run['worker_pid']] if run['worker_pid'] is not None else []
        for item in conn.execute("SELECT payload FROM task_events WHERE task_id=? AND run_id=? "
                                 "AND kind IN ('spawned','worker_bound','worker_registered')", (card, prior)):
            pids.append(json.loads(item[0]).get('pid'))
        if any(type(pid) is not int or pid <= 0 or pid_exists(pid) for pid in pids):
            return {'denied': 'prior-worker'}
        event = conn.execute("SELECT payload FROM task_events WHERE task_id=? AND run_id=? "
                             "AND kind='block_loop_detected' ORDER BY id DESC LIMIT 1", (card, prior)).fetchone()
        block = json.loads(event[0]) if event else {}
        if (row['block_kind'] != block_kind or block.get('kind') != block_kind
                or block.get('reason') != scope['reason'] or run['summary'] != scope['reason']):
            return {'denied': 'reason'}
        if ('blockKind' in scope and (block.get('source_status') not in ('ready', 'review')
                or (block_kind == 'transient' and block.get('source_status') != 'ready')
                or block.get('limit') != BLOCK_RECURRENCE_LIMIT or type(block.get('recurrences')) is not int
                or block['recurrences'] != row['block_recurrences'] or block['recurrences'] < BLOCK_RECURRENCE_LIMIT)):
            return {'denied': 'block-loop'}
        if redact_review_value(guidance) != guidance:
            return {'denied': 'guidance'}
        conn.execute("UPDATE tasks SET status='todo' WHERE id=?", (card,))
        _insert_comment(conn, card, 'native-recovery', guidance, int(time.time()))
        receipt = dict(operation=operation, digest=digest, card=card, prior=prior, released='todo')
        _append_event(conn, card, 'admitted_triage_release', receipt, run_id=prior)
    return receipt
