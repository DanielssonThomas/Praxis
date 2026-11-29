"""Read or activate a native skill command from the managed Manager's profile."""
from contextlib import redirect_stdout
import json
import sys


request = json.load(sys.stdin)
with redirect_stdout(sys.stderr):
    from agent.skill_commands import (
        build_skill_invocation_message,
        get_skill_commands,
        resolve_skill_command_key,
    )

    if request is None:
        result = [
            {"name": key[1:], "description": skill["description"]}
            for key, skill in sorted(get_skill_commands().items())
        ]
    else:
        key = resolve_skill_command_key(request["name"])
        result = None if key is None else build_skill_invocation_message(
            key, user_instruction=request["instruction"], task_id=request["sessionId"],
        )

print(json.dumps(result, ensure_ascii=False))
