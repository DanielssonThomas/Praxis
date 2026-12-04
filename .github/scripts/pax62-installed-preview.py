import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

root = Path(sys.argv[1]).resolve(strict=True)
assert os.name == 'nt' and root.name == 'praxis-pax-62-installed'
install = (root / 'install').resolve(strict=True)
fixture = Path(tempfile.mkdtemp(prefix='preview-', dir=root))
board = fixture / 'board'
state = fixture / 'managed'
for directory in (board, state, fixture/'appdata', fixture/'localappdata', fixture/'codex', fixture/'temp'):
    directory.mkdir()
stock = Path(sys.executable).absolute().parents[2]
assert stock.is_relative_to(root) and stock.name == 'hermes-agent-a428f5344f777ccafe389c79d5b09384abef1437'
for key in list(os.environ):
    if key.startswith(('HERMES_', 'PRAXIS_', 'CODEX_')):
        del os.environ[key]
os.environ.update(HERMES_HOME=str(board), HERMES_KANBAN_HOME=str(board), HERMES_DISABLE_LAZY_INSTALLS='1')
sys.path.insert(0,str(stock))
from hermes_cli import kanban_db as owner
from hermes_cli.kanban_db_connect import connect_closing, init_db
assert Path(owner.__file__).resolve().is_relative_to(stock)
database = init_db(db_path=board/'kanban.db')
cloud, site, issue_id = 'fixture-cloud', 'fixture.atlassian.net', '10025'
with connect_closing(db_path=database) as connection:
    card = owner.create_task(connection, title='Fixture exact binding', assignee='fixture', project_id='',
                             idempotency_key=f'jira:{cloud}:{issue_id}')
    unbound = owner.create_task(connection, title='[PAX-7] Only a display title', assignee='fixture', project_id='')
    archived = owner.create_task(connection, title='Archived fixture competitor', assignee='fixture', project_id='')
    assert owner.archive_task(connection, archived)
    run = owner.claim_task(connection, card, expect_assignee='fixture').current_run_id
    assert owner.block_task(connection, card, kind='needs_input', reason='Disposable fixture', expected_run_id=run)
    assert owner.unblock_task(connection,card) and owner.get_task(connection,card).status == 'ready'
    connection.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchall()

digest = lambda path: hashlib.sha256(path.read_bytes()).hexdigest()
board_hash = digest(database)
transport = """
import json, sys
from pathlib import Path
root=Path.cwd()
for line in sys.stdin:
    msg=json.loads(line)
    if 'id' not in msg:
        continue
    if msg['method']=='initialize':
        data={}
    elif msg['method']=='thread/start':
        data={'thread':{'id':'disposable-thread'}}
    else:
        assert msg['method']=='mcpServer/tool/call' and msg['params']['server']=='atlassian'
        tool=msg['params']['tool']
        with (root/'calls.txt').open('a', encoding='utf-8') as log:
            log.write(tool+'\\n')
        if tool=='getAccessibleAtlassianResources':
            value={'resources':[{'cloudId':'fixture-cloud','url':'https://fixture.atlassian.net'}]}
        else:
            assert tool=='getJiraIssue'
            args=msg['params']['arguments']
            assert args['cloudId']=='fixture-cloud' and args['issueIdOrKey']=='10025'
            issue=json.loads((root/'issue.json').read_text(encoding='utf-8'))
            if issue is None:
                print(json.dumps({'id':msg['id'],'error':{'message':'fixture unavailable'}}),flush=True)
                continue
            value={'issue':issue}
        data={'structuredContent':value}
    print(json.dumps({'id':msg['id'],'result':data}),flush=True)
"""
(fixture/'app-server').write_text(transport,encoding='utf-8')
configuration = {'enabled':False,'site':site, 'cloudId':cloud, 'hermesBoard':'default',
                 'codex':sys.executable,'boards':{'PAX':2},'defaultProject':'PAX'}
(state/'jira-mirror.json').write_text(json.dumps(configuration),encoding='utf-8')
child_env = {key:os.environ[key] for key in ('SystemRoot','COMSPEC','PATHEXT') if key in os.environ}
child_env.update(PATH=str(Path(sys.executable).parent), HOME=str(fixture), USERPROFILE=str(fixture),
                 APPDATA=str(fixture/'appdata'), LOCALAPPDATA=str(fixture/'localappdata'),
                 TEMP=str(fixture/'temp'), TMP=str(fixture/'temp'), CODEX_HOME=str(fixture/'codex'),
                 PRAXIS_KANBAN_HERMES_HOME=str(board), PRAXIS_KANBAN_BOARD='default')
node = install/'host'/'bin'/'node.exe'
cli = install/'host'/'setup'/'desktop-jira-mirror.mjs'
reasons = []

def preview(name, category, revision, expected):
    value = {'id':issue_id,'key':'PAX-7','fields':{'status':{'id':'101' if name=='To Do' else '102',
             'name':name,'statusCategory':{'key':category}},'updated':f'2025-01-01T{revision}:00:00.000Z'}} if name else None
    (fixture/'issue.json').write_text(json.dumps(value),encoding='utf-8')
    output = subprocess.run([str(node),str(cli),'--preview',str(state)], cwd=fixture, env=child_env,
                            text=True, capture_output=True, check=True, timeout=20)
    observed = {row['cardId']:row for row in json.loads(output.stdout)}
    assert observed[card]['reason']==expected, observed
    assert observed[card]['eligibleForApproval']==(expected=='eligible_for_approval')
    assert observed[unbound]['reason']=='missing_binding'
    if expected=='eligible_for_approval':
        assert observed[card]['receipt']['scope']==dict(cloudId=cloud,site=site,issueId=issue_id,board='default',cardId=card)
    if expected=='ambiguous_binding':
        assert observed[archived]['reason']==expected and sorted(observed[card]['competingCards'])==sorted([archived,card])
    assert digest(database)==board_hash
    reasons.append(expected)

preview('To Do','new', '19', 'eligible_for_approval')
preview('On Hold','indeterminate', '20', 'jira_on_hold')
preview('To Do','new', '19', 'jira_stale')
preview(None, None, None, 'jira_unavailable')
preview('Done','done','21','jira_done')
call_log = fixture/'calls.txt'
before_ambiguous = call_log.read_text(encoding='utf-8').splitlines()
(state/'jira-prepared-status.json').write_text(json.dumps({'enabled':False,'site':site,'cloudId':cloud,
    'links':[{'issueId':issue_id,'taskId':archived}]}),encoding='utf-8')
preview('Done','done','21','ambiguous_binding')
calls = call_log.read_text(encoding='utf-8').splitlines()
assert calls == before_ambiguous == ['getAccessibleAtlassianResources','getJiraIssue'] * 5
with connect_closing(db_path=database) as connection:
    assert len(owner.list_runs(connection, card))==1 and owner.list_runs(connection,card)[0].id==run
    assert owner.get_task(connection,card).status=='ready' and owner.get_task(connection,archived).status=='archived'
assert digest(database)==board_hash
print(json.dumps({'source':'233a123675fa11f0e2af6bd32599444c9a034a74', 'surface':'installed Windows x64 NSIS host CLI',
    'node':subprocess.check_output([str(node),'--version'],text=True).strip(),'hermes':'0.23.5 a428f534',
    'responses':reasons,'jiraReadCalls':len(calls),'nativeDatabaseSha256Before':board_hash,
    'nativeDatabaseSha256After':digest(database),'preservedNativeRuns':1,'providerWorkers':0,
    'isolatedFixture':fixture.name},indent=2))
