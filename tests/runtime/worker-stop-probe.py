import asyncio
import json
from pathlib import Path
import sys

from hermes_cli.kanban_db_connect import connect_closing
from hermes_cli.praxis_owner_stop_control import apply_reviewed_stop, observe_reviewed_stop, reviewed_stop_scope

board, card, run, mode = Path(sys.argv[1]), sys.argv[2], int(sys.argv[3]), sys.argv[4]
with connect_closing(db_path=board) as conn:
    if mode == 'prepare':
        scope = reviewed_stop_scope(conn, "default", card, run)
        print(json.dumps({**scope, "approval": "a" * 64}))
    elif mode == "apply":
        print(json.dumps(asyncio.run(apply_reviewed_stop(conn, 'default', json.loads(sys.stdin.read())))))
    else:
        assert mode == "observe"
        print(json.dumps(observe_reviewed_stop(conn, 'default', json.loads(sys.stdin.read()))))
