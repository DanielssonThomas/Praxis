"""Private integration checks; callers must use qualify.py."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
from threading import Barrier

root = Path(os.environ['QUALIFICATION_ROOT']).resolve(strict=True)
assert root.drive.upper() == 'D:' and Path(os.environ['HERMES_HOME']) == root/'profile'
source = Path(os.environ['QUALIFICATION_SOURCE']).resolve(strict=True)
assert source.is_relative_to(root)
sys.path.insert(0, str(source))
from hermes_cli import kanban_db as owner
from hermes_cli.kanban_db_connect import connect_closing, init_db
assert Path(owner.__file__).resolve().is_relative_to(root)
db = init_db(db_path=root/'profile/kanban.db')
checkout = root/'checkout'
checkout.mkdir()
connect = lambda: connect_closing(db_path=db)


def digest(scope):
    return hashlib.sha256(json.dumps(scope, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()


def prepare(c, *, historical='exited'):
    t = owner.create_task(c, title='Fixture', body='Approved scope', assignee='fixture', workspace_kind='dir', workspace_path=str(checkout), project_id='')
    for status in ('blocked', 'triage'):
        run = owner.claim_task(c,t,expect_assignee='fixture').current_run_id
        if status == 'triage' and historical != 'none':
            # Register a harmless local probe and retain its birth evidence after exit.
            from hermes_cli.kanban_db_dispatch import adopt_worker_pid
            if historical == 'live':
                assert adopt_worker_pid(c, t, run, os.getpid())
            else:
                with subprocess.Popen([sys.executable,'-'],stdin=subprocess.PIPE) as probe:
                    assert adopt_worker_pid(c, t, run, probe.pid)
                    probe.communicate(timeout=10)
        assert owner.block_task(c,t,kind='needs_input',reason='Fixture input',expected_run_id=run)
        if status == 'triage' and historical != 'none':
            settled = c.execute('SELECT worker_pid,worker_started_at FROM tasks WHERE id=?',(t,)).fetchone()
            assert settled[0] is None and settled[1] is not None
        assert owner.get_task(c,t).status == status
        if status == 'blocked': assert owner.unblock_task(c,t)
    scope = dict(board=str(db.resolve()), card=t, title='Fixture', body='Approved scope', receiver='fixture', checkout=str(checkout), prior=run, reason='Fixture input', guidance='Continue the verified fixture.')
    return dict(operation='operation-'+t, scope=scope, digest=digest(scope))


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

barrier = Barrier(2)
def retry(_):
    with connect() as c:
        barrier.wait(10)
        return owner.resume_admitted_triage(c,request)
with ThreadPoolExecutor(2) as pool:
    one,two = list(pool.map(retry,range(2)))
assert one == two and one['operation'] == request['operation']
# A fresh process with no knowledge of the returned receipt reconciles the admission.
helper = source / 'praxis-hermes-triage-recovery.py'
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
    client = Path(__file__).resolve().parents[3] / 'tests' / 'runtime' / 'hermes-owner-client.mjs'

    def through_adapter(descriptor=None):
        data = '' if descriptor is None else json.dumps(descriptor)
        result = subprocess.run(['node', str(client), str(hermes), str(db.parent)], input=data,
                                text=True, capture_output=True, check=True)
        return json.loads(result.stdout)

    observed = through_adapter()
    assert observed['available'] and observed['capability'] == 'conditional-triage-v1', observed
    with connect() as c:
        request = prepare(c)
        original = owner.list_runs(c, request['scope']['card'])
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
                      ownerSha256=hashlib.sha256(Path(owner.__file__).read_bytes()).hexdigest())))
