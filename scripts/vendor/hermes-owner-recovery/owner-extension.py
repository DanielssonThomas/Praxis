from hermes_cli.praxis_owner_checkout import lock_checkout as lock_triage_checkout

_PREPARED_EXECUTION_OVERRIDES = ('model_override', 'provider_override', 'reasoning_effort', 'skills',
                                'goal_max_turns', 'max_runtime_seconds',
                                'workflow_template_id', 'current_step_key')


def _uses_prepared_execution_defaults(task, max_retries=None):
    return (task['goal_mode'] == 0 and task['completion_contract'] == 'local-only'
            and task['max_retries'] == max_retries
            and all(task[key] is None for key in _PREPARED_EXECUTION_OVERRIDES))


def validate_triage_admission(request):
    import re

    if not isinstance(request, dict) or set(request) != {'operation', 'scope', 'digest'}:
        return {'denied': 'descriptor'}
    operation, scope = request['operation'], request['scope']
    keys = {'board', 'card', 'prior', 'title', 'body', 'receiver', 'checkout', 'checkoutIdentity', 'reason', 'guidance'}
    exact = keys | {'blockKind', 'maxRetries'}
    question_keys = {'priorClaim', 'questionId', 'replyId', 'answer'}
    checkpoint_keys = exact | question_keys | {'checkpoint'}
    if (not isinstance(operation, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,96}', operation)
            or not isinstance(scope, dict) or set(scope) not in (
                keys, keys | {'blockKind'}, exact, exact | question_keys, checkpoint_keys,
                checkpoint_keys | {'blockLoop', 'checkpointRun', 'blockRecurrences'})
            or type(scope['prior']) is not int or scope['prior'] < 1
            or any(not isinstance(scope[k], str) for k in keys - {'prior'})):
        return {'denied': 'descriptor'}
    if scope.get('blockKind', 'needs_input') not in ('needs_input', 'transient'):
        return {'denied': 'block-kind'}
    max_retries = scope.get('maxRetries')
    if max_retries is not None and (type(max_retries) is not int or max_retries != 1):
        return {'denied': 'execution'}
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
    if 'answer' in scope:
        if (scope['blockKind'] != 'needs_input'
                or any(not isinstance(scope[key], str) for key in question_keys)
                or not re.fullmatch(r'[a-f0-9]{64}', scope['priorClaim'])
                or not re.fullmatch(r'event_[a-f0-9]{64}', scope['questionId'])
                or not re.fullmatch(r'event_message_[a-f0-9]{64}', scope['replyId'])):
            return {'denied': 'question'}
        if 'checkpoint' in scope and (not isinstance(scope['checkpoint'], str)
                                      or not re.fullmatch(r'[a-f0-9]{64}', scope['checkpoint'])):
            return {'denied': 'question'}
        if 'blockLoop' in scope and (scope['blockLoop'] is not True or type(scope['checkpointRun']) is not int
                                     or not 1 <= scope['checkpointRun'] <= scope['prior']):
            return {'denied': 'checkpoint-run'}
        if 'blockLoop' in scope and (type(scope['blockRecurrences']) is not int or scope['blockRecurrences'] < BLOCK_RECURRENCE_LIMIT):
            return {'denied': 'block-loop'}
        answer = scope['answer']
        try:
            if (not answer or answer.strip() != answer or len(answer.encode('utf-8', 'strict')) > 1400
                    or any(not char.isprintable() and char not in '\n\t' for char in answer)):
                return {'denied': 'answer'}
        except UnicodeError:
            return {'denied': 'answer'}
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
    answered_question = 'answer' in scope
    event_kind = 'admitted_question_continuation' if answered_question else 'admitted_triage_release'
    with ExitStack() as checkout_handles, write_txn(conn):
        if request['digest'] != digest:
            return {'denied': 'digest'}
        board = next(row[2] for row in conn.execute('PRAGMA database_list') if row[1] == 'main')
        if str(Path(board).resolve(strict=True)) != scope['board']:
            return {'denied': 'board'}
        old = conn.execute("SELECT kind,task_id,run_id,payload FROM task_events WHERE kind IN "
                           "('admitted_triage_release','admitted_question_continuation') "
                           "AND json_extract(payload,'$.operation')=? LIMIT 2", (operation,)).fetchall()
        if old:
            receipt = json.loads(old[0]['payload'])
            if len(old) != 1 or (old[0]['kind'], old[0]['task_id'], old[0]['run_id']) != (event_kind, card, prior) \
                    or receipt.get('digest') != digest:
                return {'denied': 'operation-conflict'}
            if answered_question and not _matches_answer_receipt(conn, scope, receipt):
                return {'denied': 'operation-conflict'}
            return receipt
        if answered_question and _question_reply_used(conn, scope):
            return {'denied': 'reply-used'}
        row = conn.execute('SELECT * FROM tasks WHERE id=?', (card,)).fetchone()
        expected_status = 'blocked' if answered_question and 'blockLoop' not in scope else 'triage'
        if not row or row['status'] != expected_status or any(row[k] is not None for k in (
                'claim_lock', 'claim_expires', 'worker_pid', 'current_run_id')):
            return {'denied': 'state'}
        if scope['receiver'] != row['assignee'] or not scope['receiver']:
            return {'denied': 'receiver'}
        if not _uses_prepared_execution_defaults(row, scope.get('maxRetries')):
            return {'denied': 'execution'}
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
        if answered_question and hashlib.sha256(run['claim_lock'].encode()).hexdigest() != scope['priorClaim']:
            return {'denied': 'prior-claim'}
        pids = [run['worker_pid']] if run['worker_pid'] is not None else []
        for item in conn.execute("SELECT payload FROM task_events WHERE task_id=? AND run_id=? "
                                 "AND kind IN ('spawned','worker_bound','worker_registered')", (card, prior)):
            pids.append(json.loads(item[0]).get('pid'))
        if any(type(pid) is not int or pid <= 0 or pid_exists(pid) for pid in pids):
            return {'denied': 'prior-worker'}
        if answered_question:
            refused = _validate_blocking_question(conn, row, run, scope)
            if refused:
                return refused
        else:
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
        receipt = dict(operation=operation, digest=digest, card=card, prior=prior, released='todo')
        _insert_comment(conn, card, 'native-recovery', guidance, int(time.time()))
        if answered_question:
            question, reply = scope['questionId'], scope['replyId']
            _insert_comment(conn, card, 'native-recovery', _question_answer_note(scope), int(time.time()))
            comment = conn.execute('SELECT last_insert_rowid()').fetchone()[0]
            receipt.update(questionId=question, replyId=reply, commentId=comment)
        _append_event(conn, card, event_kind, receipt, run_id=prior)
    return receipt

def _question_answer_note(scope):
    return (f'Operator-reviewed answer to Worker question {scope["questionId"]} (reply {scope["replyId"]}).\n\n'
            f'{scope["answer"]}')


def _matches_answer_receipt(conn, scope, receipt):
    return ((receipt.get('questionId'), receipt.get('replyId')) == (scope['questionId'], scope['replyId'])
            and type(receipt.get('commentId')) is int
            and conn.execute("SELECT 1 FROM task_comments WHERE id=? AND task_id=? AND author='native-recovery' AND body=?",
                             (receipt['commentId'], scope['card'], _question_answer_note(scope))).fetchone() is not None)

def _question_reply_used(conn, scope):
    message_operation = 'message_' + scope['replyId'].removeprefix('event_message_')
    return conn.execute(
        "SELECT 1 FROM task_events WHERE (kind='admitted_question_continuation' AND "
        "(json_extract(payload,'$.questionId')=? OR json_extract(payload,'$.replyId')=? "
        "OR (task_id=? AND run_id=?))) OR (kind='admitted_worker_message' AND json_extract(payload,'$.operation')=?) "
        "LIMIT 1", (scope['questionId'], scope['replyId'], scope['card'], scope['prior'], message_operation),
    ).fetchone() is not None


def _validate_blocking_question(conn, row, run, scope):
    import json
    import re
    from hermes_cli.kanban_db import redact_review_value

    events = conn.execute("SELECT kind,payload FROM task_events WHERE task_id=? AND run_id=? "
                          "AND kind IN ('blocked','block_loop_detected') LIMIT 2",
                          (scope['card'], scope['prior'])).fetchall()
    block = json.loads(events[0]['payload']) if len(events) == 1 else {}
    reason = scope['reason']
    questions = re.findall(r'(?<![A-Za-z0-9_])event_[a-f0-9]{64}(?![A-Za-z0-9_])', reason)
    if 'blockLoop' in scope:
        recurrences = row['block_recurrences']
        expected = dict(kind='needs_input', reason=reason, recurrences=recurrences, source_status='ready',
                        limit=BLOCK_RECURRENCE_LIMIT)
        if (len(events) != 1 or events[0]['kind'] != 'block_loop_detected'
                or type(recurrences) is not int or recurrences != scope['blockRecurrences']):
            return {'denied': 'block-loop'}
        if scope['checkpointRun'] != scope['prior']:
            previous = conn.execute('SELECT id,status,outcome,ended_at FROM task_runs WHERE task_id=? AND id<? '
                                    'ORDER BY id DESC LIMIT 1', (scope['card'], scope['prior'])).fetchone()
            if (not previous or previous['id'] != scope['checkpointRun'] or previous['ended_at'] is None
                    or previous['status'] != 'blocked' or previous['outcome'] != 'blocked'):
                return {'denied': 'checkpoint-run'}
        linked = (questions == [scope['questionId']] and len(re.findall(
            r'(?<![A-Za-z0-9_])event_', reason, re.IGNORECASE | re.ASCII)) == 1)
    elif 'checkpoint' in scope:
        expected = dict(kind='needs_input', reason=reason, recurrences=1, source_status='ready')
        checkpoints = re.findall(r'(?<![A-Za-z0-9_])checkpoint ([a-f0-9]{64})(?![A-Za-z0-9_])', reason)
        runs = re.findall(r'(?<![A-Za-z0-9_])native run ([0-9]+)(?![A-Za-z0-9_])', reason)
        linked = (not re.search(r'(?<![A-Za-z0-9_])event_', reason, re.IGNORECASE | re.ASCII)
                  and checkpoints == [scope['checkpoint']] and runs == [str(scope['prior'])])
    else:
        expected = dict(kind='needs_input', reason=reason, recurrences=1, source_status='ready')
        linked = questions == [scope['questionId']]
    if (row['block_kind'] != 'needs_input' or row['block_recurrences'] != expected['recurrences'] or run['summary'] != reason
            or block != expected
            or not linked):
        return {'denied': 'question'}
    if redact_review_value(scope['answer']) != scope['answer']:
        return {'denied': 'answer'}
    return None


_PREPARED_ADOPTION_EVENT = 'admitted_prepared_adoption'


def validate_prepared_admission(request):
    import re

    if not isinstance(request, dict) or set(request) != {'operation', 'scope', 'digest'}:
        return {'denied': 'descriptor'}
    operation, scope, digest = request['operation'], request['scope'], request['digest']
    keys = {'approval', 'board', 'branch', 'card', 'checkout', 'checkoutIdentity', 'intakeKey',
            'intakeDigest', 'preparedKey', 'receiver', 'revision', 'instructions'}
    if (not isinstance(scope, dict) or set(scope) != keys
            or any(not isinstance(scope[key], str) for key in keys)
            or not isinstance(operation, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,96}', operation)
            or not isinstance(digest, str) or not re.fullmatch(r'[a-f0-9]{64}', digest)):
        return {'denied': 'descriptor'}
    for key, pattern in {
        'approval': r'[a-f0-9]{64}',
        'branch': r'praxis/worker/[a-f0-9]{64}',
        'card': r't_[a-f0-9]{8,64}',
        'checkoutIdentity': r'[a-f0-9]{16}:[a-f0-9]{32}',
        'intakeDigest': r'[a-f0-9]{64}',
        'intakeKey': r'intake_[a-f0-9-]{36}',
        'preparedKey': r'worker_[a-f0-9]{64}',
        'receiver': r'[a-z0-9][a-z0-9_-]{0,63}',
        'revision': r'(?:[a-f0-9]{40}|[a-f0-9]{64})',
    }.items():
        if not re.fullmatch(pattern, scope[key]):
            return {'denied': 'descriptor'}
    if scope['branch'] != 'praxis/worker/' + scope['preparedKey'][7:]:
        return {'denied': 'branch'}
    try:
        for value in scope.values():
            value.encode('utf-8', 'strict')
    except UnicodeError:
        return {'denied': 'descriptor'}
    instructions = scope['instructions']
    if (not instructions.strip() or len(instructions.encode()) > 22_000
            or any(not char.isprintable() and char not in '\n\t' for char in instructions)):
        return {'denied': 'instructions'}
    return None


def _prepared_checkout_ref(checkout):
    import os
    import subprocess
    from pathlib import Path

    paths = os.environ.get('PATH', '').split(os.pathsep)
    git = next((path / 'git.exe' for path in map(Path, paths)
                if path.is_absolute() and (path / 'git.exe').is_file()), None)
    if not git:
        return None
    env = {key: value for key, value in os.environ.items()
           if key.upper() in {'PATH', 'SYSTEMROOT', 'TEMP', 'TMP'}}
    env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='NUL', GIT_TERMINAL_PROMPT='0',
               GIT_NO_REPLACE_OBJECTS='1', LC_ALL='C')
    prefix = [str(git.resolve(strict=True)), '--no-optional-locks', '-C', checkout,
              '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
              '-c', 'submodule.recurse=false', '-c', 'protocol.allow=never']

    def inspect(*args):
        response = subprocess.run([*prefix, *args], env=env, stdin=subprocess.DEVNULL,
                                  capture_output=True, timeout=2, check=True, creationflags=subprocess.CREATE_NO_WINDOW)
        return response.stdout.decode('utf-8', 'strict').rstrip('\r\n')

    # Git must identify this exact worktree rather than walking to a parent repository.
    if Path(inspect('rev-parse', '--show-toplevel')).resolve(strict=True) != Path(checkout):
        return None
    return inspect('symbolic-ref', '--quiet', 'HEAD'), inspect('rev-parse', '--verify', 'HEAD^{commit}')


def _prepared_comments(conn, card, instructions, now):
    from hermes_cli.kanban_db import _insert_comment

    # Hermes includes recent comments in the worker context with a 2 KiB
    # per-comment bound. Preserve the approved brief without replacing intake.
    parts = []
    part = []
    size = 0
    for char in instructions:
        length = len(char.encode())
        if size + length > 1850:
            parts.append(''.join(part))
            part, size = [], 0
        part.append(char)
        size += length
    if part:
        parts.append(''.join(part))
    for number, part in enumerate(parts, 1):
        _insert_comment(conn, card, 'praxis-prepared', f'Approved prepared assignment ({number}/{len(parts)})\n{part}', now)


def adopt_admitted_prepared_card(conn, request):
    import hashlib
    import json
    import subprocess
    import time
    from contextlib import ExitStack
    from pathlib import Path
    from hermes_cli.kanban_db import _append_event, _landing_status_after_parents, redact_review_value, write_txn

    invalid = validate_prepared_admission(request)
    if invalid:
        return invalid
    operation, scope = request['operation'], request['scope']
    digest = hashlib.sha256(json.dumps(scope, sort_keys=True, ensure_ascii=False,
                                        separators=(',', ':')).encode()).hexdigest()
    card, prepared = scope['card'], scope['preparedKey']
    with ExitStack() as checkout_handles, write_txn(conn):
        if request['digest'] != digest:
            return {'denied': 'digest'}
        board = next(row[2] for row in conn.execute('PRAGMA database_list') if row[1] == 'main')
        if str(Path(board).resolve(strict=True)) != scope['board']:
            return {'denied': 'board'}
        old = conn.execute("SELECT payload FROM task_events WHERE kind=? "
                           "AND json_extract(payload,'$.operation')=?", (_PREPARED_ADOPTION_EVENT, operation)).fetchone()
        if old:
            receipt = json.loads(old[0])
            return receipt if receipt['digest'] == digest else {'denied': 'operation-conflict'}
        competing = conn.execute("SELECT 1 FROM task_events WHERE kind=? AND (task_id=? "
                                 "OR json_extract(payload,'$.preparedKey')=?)",
                                 (_PREPARED_ADOPTION_EVENT, card, prepared)).fetchone()
        if competing or conn.execute('SELECT 1 FROM tasks WHERE idempotency_key=?', (prepared,)).fetchone():
            return {'denied': 'prepared-conflict'}
        row = conn.execute('SELECT * FROM tasks WHERE id=?', (card,)).fetchone()
        if not row or row['status'] != 'blocked' or row['workspace_kind'] != 'scratch' or any(
                row[key] is not None for key in ('claim_lock', 'claim_expires', 'worker_pid', 'worker_started_at',
                    'current_run_id', 'assignee', 'workspace_path', 'branch_name', 'block_kind',
                    'started_at', 'completed_at', 'last_failure_error')):
            return {'denied': 'state'}
        # A held intake has no per-card execution overrides. The prepared
        # enrollment qualifies the receiver profile and its default runtime.
        if not _uses_prepared_execution_defaults(row) or any(row[key] is not None for key in ('session_id', 'project_id', 'tenant')):
            return {'denied': 'execution'}
        intake = json.dumps([row['title'], row['body']], ensure_ascii=False, separators=(',', ':')).encode()
        if row['idempotency_key'] != scope['intakeKey'] or hashlib.sha256(intake).hexdigest() != scope['intakeDigest']:
            return {'denied': 'intake'}
        if conn.execute('SELECT 1 FROM tasks WHERE idempotency_key=? AND id<>?', (scope['intakeKey'], card)).fetchone():
            return {'denied': 'intake'}
        if conn.execute('SELECT 1 FROM task_runs WHERE task_id=?', (card,)).fetchone():
            return {'denied': 'prior'}
        try:
            identity = lock_triage_checkout(scope['checkout'], checkout_handles)
            if identity != scope['checkoutIdentity']:
                return {'denied': 'checkout-identity'}
            ref = _prepared_checkout_ref(scope['checkout'])
            if not ref or ref[0] != 'refs/heads/' + scope['branch']:
                return {'denied': 'branch'}
            if ref[1] != scope['revision']:
                return {'denied': 'revision'}
        except (OSError, ValueError, subprocess.SubprocessError):
            return {'denied': 'checkout-unavailable'}
        if redact_review_value(scope['instructions']) != scope['instructions']:
            return {'denied': 'instructions'}
        status = _landing_status_after_parents(conn, card)
        conn.execute("UPDATE tasks SET status=?, assignee=?, workspace_kind='dir', workspace_path=?, "
                     "branch_name=?, max_retries=1 WHERE id=?",
                     (status, scope['receiver'], scope['checkout'], scope['branch'], card))
        _prepared_comments(conn, card, scope['instructions'], int(time.time()))
        receipt = dict(operation=operation, digest=digest, card=card, preparedKey=prepared,
                       approval=scope['approval'], intakeKey=scope['intakeKey'], branch=scope['branch'], released=status)
        _append_event(conn, card, _PREPARED_ADOPTION_EVENT, receipt)
    return receipt
