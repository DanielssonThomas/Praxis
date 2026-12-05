import asyncio
import hashlib
import json
from pathlib import Path
import sys

from hermes_cli.kanban_db_connect import connect_closing
from hermes_cli.praxis_owner_stop import stop_process_identity
from hermes_cli.praxis_owner_stop_control import _session_evidence, apply_reviewed_stop, observe_reviewed_stop

board, card, run, mode = Path(sys.argv[1]), sys.argv[2], int(sys.argv[3]), sys.argv[4]
with connect_closing(db_path=board) as conn:
    if mode == 'prepare':
        _, native = _session_evidence(conn, 'default', {'card': card, 'run': run})
        claim = conn.execute('SELECT claim_lock FROM tasks WHERE id=? AND current_run_id=?', (card, run)).fetchone()[0]
        scope = dict(board=str(board), card=card, run=run, generation=native['generation'], epoch=native['epoch'], approval='a'*64,
                     claim=hashlib.sha256(claim.encode()).hexdigest(),
                     identity=stop_process_identity(conn, card, run, claim))
        print(json.dumps(scope))
    elif mode == "apply":
        print(json.dumps(asyncio.run(apply_reviewed_stop(conn, 'default', json.loads(sys.stdin.read())))))
    else:
        assert mode == "observe"
        print(json.dumps(observe_reviewed_stop(conn, 'default', json.loads(sys.stdin.read()))))
