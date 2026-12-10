"""Private integration checks; callers must use qualify.py."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
import hashlib
from importlib import import_module
import json
import os
from pathlib import Path
from runpy import run_path
import subprocess
import sys
from threading import Barrier

root = Path(os.environ['QUALIFICATION_ROOT']).resolve(strict=True)
assert root.drive.upper() == 'D:' and Path(os.environ['HERMES_HOME']) == root/'profile'
source = Path(os.environ['QUALIFICATION_SOURCE']).resolve(strict=True)
assert source.is_relative_to(root)
helper = source / 'praxis-hermes-triage-recovery.py'
verified = run_path(str(helper), run_name='reviewed_owner_import_fixture')
pin = verified['verified_owner']()
assert pin, 'The fixture could not qualify the owner source'
for source_name in pin['sourceSha256']:
    module = import_module('hermes_cli.' + Path(source_name).stem)
    assert isinstance(module.__loader__, verified['ReviewedSourceLoader']), source_name
from hermes_cli import kanban_db as owner
from hermes_cli.kanban_db_connect import connect_closing, init_db
assert Path(owner.__file__).resolve().is_relative_to(root)
db = init_db(db_path=root/'profile/kanban.db')
checkout = root/'checkout'
checkout.mkdir()
connect = lambda: connect_closing(db_path=db)


def digest(scope):
    return hashlib.sha256(json.dumps(scope, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()


def prepare(c, *, historical='exited', checkout_path=checkout, block_kind='needs_input', repeats=True, reason='Fixture input'):
    t = owner.create_task(c, title='Fixture', body='Approved scope', assignee='fixture', workspace_kind='dir', workspace_path=str(checkout_path), project_id='')
    for status in ('blocked', 'triage') if repeats else ('blocked',):
        run = owner.claim_task(c,t,expect_assignee='fixture').current_run_id
        observed_reason = reason(run) if callable(reason) else reason
        if status == 'triage' and historical != 'none':
            # Register a harmless local probe and retain its birth evidence after exit.
            from hermes_cli.kanban_db_dispatch import adopt_worker_pid
            if historical == 'live':
                assert adopt_worker_pid(c, t, run, os.getpid())
            else:
                with subprocess.Popen([sys.executable,'-'],stdin=subprocess.PIPE) as probe:
                    assert adopt_worker_pid(c, t, run, probe.pid)
                    probe.communicate(timeout=10)
        assert owner.block_task(c,t,kind=block_kind,reason=observed_reason,expected_run_id=run)
        if status == 'triage' and historical != 'none':
            settled = c.execute('SELECT worker_pid,worker_started_at FROM tasks WHERE id=?',(t,)).fetchone()
            assert settled[0] is None and settled[1] is not None
        assert owner.get_task(c,t).status == status
        if status == 'blocked' and repeats: assert owner.unblock_task(c,t)
    with ExitStack() as handles:
        identity = owner.lock_triage_checkout(str(checkout_path), handles)
    scope = dict(board=str(db.resolve()), card=t, title='Fixture', body='Approved scope', receiver='fixture', checkout=str(checkout_path), checkoutIdentity=identity, prior=run, reason=observed_reason, guidance='Continue the verified fixture.')
    if block_kind != 'needs_input':
        scope['blockKind'] = block_kind
    return dict(operation='operation-'+t, scope=scope, digest=digest(scope))


with connect() as connection:
    ordinary = prepare(connection, block_kind='transient', repeats=False)
    assert owner.resume_admitted_triage(connection, ordinary) == {'denied':'state'}
    assert owner.get_task(connection, ordinary['scope']['card']).status == 'blocked'
    transient = prepare(connection, block_kind='transient')
    scope = transient['scope']
    card = scope['card']
    previous_runs = owner.list_runs(connection, card)
    held = connection.execute("SELECT payload FROM task_events WHERE task_id=? AND run_id=? "
                              "AND kind='block_loop_detected'", (card, scope['prior'])).fetchone()
    assert json.loads(held[0]) == dict(kind='transient', reason=scope['reason'], source_status='ready',
                                     recurrences=owner.BLOCK_RECURRENCE_LIMIT, limit=owner.BLOCK_RECURRENCE_LIMIT)
    for kind, denial in [('needs_input','reason'), ('capability','block-kind'), ('dependency','block-kind')]:
        changed = dict(scope, blockKind=kind)
        assert owner.resume_admitted_triage(connection, dict(transient, scope=changed, digest=digest(changed))) == {'denied':denial}
    assert owner.get_task(connection, card).status == 'triage'
    assert owner.list_runs(connection, card) == previous_runs
    receipt = owner.resume_admitted_triage(connection, transient)
    assert receipt.get('released') == 'todo', receipt
    assert owner.resume_admitted_triage(connection, transient) == receipt
    override = prepare(connection, block_kind='transient')
    with owner.write_txn(connection):
        connection.execute("UPDATE tasks SET model_override=? WHERE id=?", ("fixture-stale-model", override['scope']['card']))
    assert owner.resume_admitted_triage(connection, override) == {'denied': 'execution'}
    assert owner.get_task(connection, override['scope']['card']).status == 'triage'
    by_manager = prepare(connection, block_kind='transient')
    with owner.write_txn(connection):
        connection.execute("UPDATE tasks SET max_retries=1 WHERE id=?", (by_manager['scope']['card'],))
    assert owner.resume_admitted_triage(connection, by_manager) == {'denied': 'execution'}
    manager_scope = {**by_manager['scope'], 'maxRetries': 1}
    assert owner.resume_admitted_triage(connection, dict(by_manager, scope=manager_scope,
                                                       digest=digest(manager_scope)))['released'] == 'todo'
    assert owner.list_runs(connection, card) == previous_runs
    owner.recompute_ready(connection)
    assert owner.claim_task(connection, card, expect_assignee='fixture').current_run_id != scope['prior']
    assert owner.claim_task(connection, card, expect_assignee='fixture') is None
    assert len(owner.list_runs(connection, card)) == len(previous_runs) + 1


with connect() as a, connect() as b:
    request = prepare(a)
    t = request['scope']['card']
    before = owner.list_runs(a,t)
    assert owner.assign_task(b,t,'different')
    assert owner.resume_admitted_triage(a, request) == {'denied':'receiver'}
    assert owner.get_task(a,t).status == 'triage' and owner.list_runs(a,t) == before
    request = prepare(a)
    t = request['scope']['card']
    before = owner.list_runs(a,t)
    for field, value, reason in [('body','Different','scope'), ('prior',1,'prior'), ('checkout',str(root),'checkout'), ('reason','different','reason')]:
        scope = dict(request['scope'], **{field:value})
        assert owner.resume_admitted_triage(a,dict(request,scope=scope,digest=digest(scope))) == {'denied':reason}
    assert owner.resume_admitted_triage(a,dict(request,digest='0'*64)) == {'denied':'digest'}
    assert owner.get_task(a,t).status == 'triage' and owner.list_runs(a,t) == before

physical_parent = root / 'checkout-parent'
physical = physical_parent / 'physical'
physical.mkdir(parents=True)
with connect() as c:
    protected = prepare(c, checkout_path=physical)
    original_card = protected['scope']['card']
    original_runs = owner.list_runs(c, original_card)
    with ExitStack() as handles:
        assert owner.lock_triage_checkout(str(physical), handles) == protected['scope']['checkoutIdentity']
        for directory in (physical, physical_parent):
            try:
                directory.rename(root / 'must-not-move')
            except PermissionError:
                pass
            else:
                raise AssertionError('The open owner handles permitted a checkout path rename')
    preserved = physical.rename(root / 'preserved')
    physical.mkdir()
    assert owner.resume_admitted_triage(c, protected) == {'denied': 'checkout-identity'}
    physical.rmdir()
    assert owner.resume_admitted_triage(c, protected) == {'denied': 'checkout-unavailable'}
    subprocess.run(['cmd.exe', '/d', '/c', 'mklink', '/J', str(physical), str(preserved)], capture_output=True, check=True)
    try:
        assert owner.resume_admitted_triage(c, protected) == {'denied': 'checkout-unavailable'}
    finally:
        physical.rmdir()
    assert owner.get_task(c, original_card).status == 'triage' and owner.list_runs(c, original_card) == original_runs
    preserved.rename(physical)
    accepted = owner.resume_admitted_triage(c, protected)
    assert accepted['released'] == 'todo' and accepted['card'] == original_card
    physical.rename(preserved)
    physical.mkdir()
    assert owner.resume_admitted_triage(c, protected) == accepted

barrier = Barrier(2)
def retry(_):
    with connect() as c:
        barrier.wait(10)
        return owner.resume_admitted_triage(c,request)
with ThreadPoolExecutor(2) as pool:
    one,two = list(pool.map(retry,range(2)))
assert one == two and one['operation'] == request['operation']
# A fresh process with no knowledge of the returned receipt reconciles the admission.
restarted = subprocess.run([sys.executable,'-I','-B',str(helper)],input=json.dumps(request),text=True,capture_output=True,check=True)
assert json.loads(restarted.stdout) == one, restarted.stdout
with connect() as c:
    changed = dict(request['scope'],guidance='Different approved text.')
    assert owner.resume_admitted_triage(c,dict(request,scope=changed,digest=digest(changed))) == {'denied':'operation-conflict'}
    assert owner.get_task(c,t).status == 'todo' and owner.list_runs(c,t) == before
    owner.recompute_ready(c)
    third = owner.claim_task(c,t,expect_assignee='fixture').current_run_id
    assert owner.claim_task(c,t,expect_assignee='fixture') is None
    assert owner.resume_admitted_triage(c,request) == one
    after = owner.list_runs(c,t)
    assert len(after) == len(before)+1 and all(r in after for r in before)
    assert c.execute('SELECT count(*) FROM task_comments WHERE task_id=? AND author=?',(t,'native-recovery')).fetchone()[0] == 1
    pending = prepare(c)
    parent = owner.create_task(c,title='Incomplete parent',assignee='fixture')
    owner.link_tasks(c,parent,pending['scope']['card'])
    assert owner.resume_admitted_triage(c,pending)['operation'] == pending['operation']
    owner.recompute_ready(c)
    assert owner.get_task(c,pending['scope']['card']).status == 'todo'
    live = prepare(c, historical='live')
    assert owner.resume_admitted_triage(c,live) == {'denied':'prior-worker'}
    lost = prepare(c, historical='none')
# Commit in a short-lived owner process with its response channel discarded.
subprocess.run([sys.executable,'-I','-B',str(helper)],input=json.dumps(lost),text=True,stdout=subprocess.DEVNULL,check=True)
with connect() as c:
    assert owner.get_task(c,lost['scope']['card']).status == 'todo'
retried = subprocess.run([sys.executable,'-I','-B',str(helper)],input=json.dumps(lost),text=True,capture_output=True,check=True)
assert json.loads(retried.stdout)['operation'] == lost['operation']
with connect() as c:
    assert c.execute("SELECT count(*) FROM task_events WHERE task_id=? AND kind='admitted_triage_release'", (lost['scope']['card'],)).fetchone()[0] == 1
adapter_evidence = None
if os.environ.get('QUALIFICATION_CHECK_ADAPTER') == '1':
    hermes = source / '.venv' / 'Scripts' / 'hermes.exe'
    assert hermes.is_file() and Path(sys.executable).resolve().parent == hermes.parent
    client = Path(__file__).resolve().parents[3] / 'tests' / 'runtime' / 'hermes' / 'owner-client.mjs'

    def through_adapter(descriptor=None):
        data = '' if descriptor is None else json.dumps(descriptor)
        result = subprocess.run(['node', str(client), str(hermes), str(db.parent)], input=data,
                                text=True, capture_output=True, check=True)
        return json.loads(result.stdout)

    observed = through_adapter()
    assert observed['available'] and observed['capability'] == 'conditional-triage-v3', observed
    with connect() as c:
        request = prepare(c)
        original = owner.list_runs(c, request['scope']['card'])
    assert through_adapter(str(checkout)) == request['scope']['checkoutIdentity']
    assert through_adapter(str(root / 'missing')) is None
    other = dict(request['scope'], receiver='other')
    assert through_adapter(dict(request, scope=other, digest=digest(other))) == {'denied': 'receiver'}
    with ThreadPoolExecutor(2) as pool:
        first, replay = list(pool.map(through_adapter, [request, request]))
    assert first == replay and first['operation'] == request['operation']
    assert through_adapter(request) == first
    with connect() as c:
        assert owner.get_task(c, first['card']).status == 'todo' and owner.list_runs(c, first['card']) == original
    adapter_evidence = dict(capability=observed, receipt=first, unchangedRunCount=len(original))

print(json.dumps(dict(receipt=one, prior=[r.id for r in before], continuation=third, restarted=True,
                      preservedParent=True, workersStarted=0, adapter=adapter_evidence,
                      reviewedSourceImports=len(pin['sourceSha256']),
                      physicalCheckout=dict(renameBlocked=True, ancestorRenameBlocked=True,
                                            refused=['replacement', 'missing', 'junction'], replayed=True),
                      ownerSha256=hashlib.sha256(Path(owner.__file__).read_bytes()).hexdigest())))

# A checkpoint-only reason can release only its exact reviewed native run and answer.
with connect() as connection:
    checkpoint = 'c' * 64
    captured = prepare(connection, repeats=False,
                       reason=lambda run: f'Paused after checkpoint {checkpoint} in native run {run}.')
    scope = captured['scope']
    card, prior = scope['card'], scope['prior']
    previous = owner.list_runs(connection, card)
    scope.update(blockKind='needs_input', maxRetries=None, checkpoint=checkpoint,
                 priorClaim=hashlib.sha256(previous[0].claim_lock.encode()).hexdigest(),
                 questionId='event_' + 'c' * 64, replyId='event_message_' + 'd' * 64,
                 answer='The checkpoint fixture answer.')
    reviewed = dict(captured, scope=scope, digest=digest(scope))
    changed = dict(scope, checkpoint='0' * 64)
    assert owner.resume_admitted_triage(connection, dict(reviewed, scope=changed, digest=digest(changed))) == {'denied': 'question'}
    assert owner.get_task(connection, card).status == 'blocked'
    receipt = owner.resume_admitted_triage(connection, reviewed)
    assert receipt.get('released') == 'todo', receipt
    assert owner.resume_admitted_triage(connection, reviewed) == receipt
    assert owner.list_runs(connection, card) == previous
    assert sum(scope['answer'] in comment.body for comment in owner.list_comments(connection, card)) == 1
    for reason in (lambda run: f'checkpoint {checkpoint} native run {run + 1}',
                   lambda run: f'checkpoint {checkpoint} checkpoint {checkpoint} native run {run}',
                   lambda run: f'checkpoint {checkpoint} native run {run} event_other'):
        invalid = prepare(connection, repeats=False, reason=reason)
        fresh = invalid['scope']
        prior_claim = owner.list_runs(connection, fresh['card'])[0].claim_lock
        fresh.update(blockKind='needs_input', maxRetries=None, checkpoint=checkpoint,
                     priorClaim=hashlib.sha256(prior_claim.encode()).hexdigest(),
                     questionId='event_' + 'e' * 64, replyId='event_message_' + 'f' * 64,
                     answer=scope['answer'])
        assert owner.resume_admitted_triage(connection, dict(invalid, digest=digest(fresh))) == {'denied': 'question'}
        assert owner.get_task(connection, fresh['card']).status == 'blocked'
print('checkpoint-linked resume: exact native release and replay, prior attempt preserved, conflicting evidence refused')

# Repeated needs-input needs its own exact reviewed answer to the latest block.
with connect() as connection:
    question = 'event_' + '1' * 64
    repeated = prepare(connection, reason=f'Waiting for reviewed answer to {question}.')
    scope = repeated['scope']
    card, prior = scope['card'], scope['prior']
    runs = owner.list_runs(connection, card)
    held = next(run for run in runs if run.id == prior)
    predecessor = next(run for run in runs if run.id < prior)
    scope.update(blockKind='needs_input', maxRetries=None, blockLoop=True, blockRecurrences=owner.BLOCK_RECURRENCE_LIMIT,
                 checkpoint='2' * 64, checkpointRun=predecessor.id,
                 priorClaim=hashlib.sha256(held.claim_lock.encode()).hexdigest(),
                 questionId=question, replyId='event_message_' + '3' * 64,
                 answer='Use the fixture checkpoint.')
    reviewed = dict(repeated, scope=scope, digest=digest(scope))
    for changed, expected in ((dict(scope, blockRecurrences=scope['blockRecurrences'] + 1), 'block-loop'),
                              (dict(scope, checkpointRun=scope['checkpointRun'] - 1), 'checkpoint-run'),
                              (dict(scope, priorClaim='0' * 64), 'prior-claim'),
                              (dict(scope, questionId='event_' + '0' * 64), 'question')):
        denied = owner.resume_admitted_triage(connection, dict(reviewed, scope=changed, digest=digest(changed)))
        assert denied == {'denied': expected}, (expected, denied)
    with owner.write_txn(connection):
        connection.execute("UPDATE task_events SET kind='blocked' WHERE task_id=? AND run_id=? AND kind='block_loop_detected'",
                           (card, prior))
    assert owner.resume_admitted_triage(connection, reviewed) == {'denied': 'block-loop'}
    with owner.write_txn(connection):
        connection.execute("UPDATE task_events SET kind='block_loop_detected' WHERE task_id=? AND run_id=? AND kind='blocked'",
                           (card, prior))
        duplicate = connection.execute(
            "INSERT INTO task_events (task_id,run_id,kind,payload,created_at) "
            "SELECT task_id,run_id,kind,payload,created_at FROM task_events "
            "WHERE task_id=? AND run_id=? AND kind='block_loop_detected'", (card, prior)).lastrowid
    assert owner.resume_admitted_triage(connection, reviewed) == {'denied': 'block-loop'}
    with owner.write_txn(connection):
        connection.execute("DELETE FROM task_events WHERE id=?", (duplicate,))
    result = owner.resume_admitted_triage(connection, reviewed)
    assert result.get('released') == 'todo', result
    assert owner.resume_admitted_triage(connection, reviewed) == result
    changed = dict(scope, checkpoint='0' * 64)
    assert owner.resume_admitted_triage(connection, dict(reviewed, scope=changed, digest=digest(changed))) == {'denied': 'operation-conflict'}
    assert owner.list_runs(connection, card) == runs
    assert sum(scope['answer'] in comment.body for comment in owner.list_comments(connection, card)) == 1
print('repeated needs-input resume: exact preceding run, bound block loop and reviewed answer replay verified')

# A question may instead name the current settled run's own checkpoint.
with connect() as connection:
    question = 'event_' + '4' * 64
    same_run = prepare(connection, reason=f'Waiting for reviewed answer to {question}.')
    scope = same_run['scope']
    card, prior = scope['card'], scope['prior']
    runs = owner.list_runs(connection, card)
    held = next(run for run in runs if run.id == prior)
    scope.update(blockKind='needs_input', maxRetries=None, blockLoop=True, blockRecurrences=owner.BLOCK_RECURRENCE_LIMIT,
                 checkpoint='5' * 64, checkpointRun=prior,
                 priorClaim=hashlib.sha256(held.claim_lock.encode()).hexdigest(),
                 questionId=question, replyId='event_message_' + '6' * 64,
                 answer='Use the fixture checkpoint from this attempt.')
    reviewed = dict(same_run, scope=scope, digest=digest(scope))
    result = owner.resume_admitted_triage(connection, reviewed)
    assert result.get('released') == 'todo', result
    assert owner.resume_admitted_triage(connection, reviewed) == result
    assert owner.list_runs(connection, card) == runs
print('repeated needs-input resume: the same settled run can supply its checkpoint')

# The blocked attempt remains immutable. Only the exact reviewed answer may release it.
with connect() as connection:
    question = 'event_' + 'a' * 64
    unanswered = prepare(connection, repeats=False, reason=f'Waiting for the answer to {question}.')
    scope = unanswered['scope']
    card, prior = scope['card'], scope['prior']
    previous = owner.list_runs(connection, card)
    scope.update(blockKind='needs_input', maxRetries=None,
                 priorClaim=hashlib.sha256(previous[0].claim_lock.encode()).hexdigest(),
                 questionId=question, replyId='event_message_' + 'b' * 64,
                 answer='The reviewed fixture answer.',
                 guidance='Continue the verified fixture.')
    request = dict(unanswered, scope=scope, digest=digest(scope))
    wrong_claim = dict(scope, priorClaim='0' * 64)
    assert owner.resume_admitted_triage(connection, dict(request, scope=wrong_claim,
                                                       digest=digest(wrong_claim))) == {'denied': 'prior-claim'}
    receipt = owner.resume_admitted_triage(connection, request)
    assert receipt.get('questionId') == scope['questionId'] and receipt.get('replyId') == scope['replyId'], receipt
    assert receipt.get('released') == 'todo'
    assert owner.get_task(connection, card).status == 'todo'
    assert owner.list_runs(connection, card) == previous
    assert sum(scope['answer'] in comment.body for comment in owner.list_comments(connection, card)) == 1
with connect() as connection:
    assert owner.resume_admitted_triage(connection, request) == receipt
    owner.recompute_ready(connection)
    successor = owner.claim_task(connection, card, expect_assignee='fixture').current_run_id
    assert successor != prior
    native_context = owner.build_worker_context(connection, card)
    assert native_context.count(scope["answer"]) == 1 and scope["replyId"] in native_context
    assert owner.block_task(connection, card, reason='A later separate problem', kind='needs_input', expected_run_id=successor)
    assert owner.resume_admitted_triage(connection, request) == receipt
    second = dict(request, operation='new-operation-'+card)
    assert owner.resume_admitted_triage(connection, second) == {'denied': 'reply-used'}
    assert owner.get_task(connection, card).status == 'triage'
    assert len(owner.list_runs(connection, card)) == 2
    assert sum(scope['answer'] in comment.body for comment in owner.list_comments(connection, card)) == 1
