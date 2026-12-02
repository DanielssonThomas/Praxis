"""Read or activate a native skill command from the managed Manager's profile."""
from contextlib import redirect_stdout
import json
from pathlib import Path
import sys


request = json.load(sys.stdin)
with redirect_stdout(sys.stderr):
    from agent.skill_commands import (
        build_skill_invocation_message,
        get_interactive_skill_commands,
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
        result = None
        managed = {"/praxis-workspace-init": "praxis-workspace-init.md", "/ticket": "hermes-manager-skill-ticket.md"}
        if key in managed:
            from hermes_constants import get_hermes_home

            installed = get_hermes_home() / "skills" / key[1:] / "SKILL.md"
            asset = Path(__file__).with_name(managed[key])
            selected = get_interactive_skill_commands().get(key, {}).get("skill_md_path")
            if (selected and Path(selected) == installed and installed.resolve() == installed
                    and installed.stat().st_size == asset.stat().st_size
                    and installed.read_bytes() == asset.read_bytes()):
                rendered = build_skill_invocation_message(
                    key, user_instruction=request["instruction"], task_id=request["sessionId"],
                )
                if rendered:
                    # Keep Hermes's activation and loaded content. Workspace summaries need no
                    # machine-specific skill directory or list of supporting files.
                    body, marker, _ = rendered.partition("\n\n[Skill directory: ")
                    expected = asset.read_text(encoding="utf-8").split("---", 2)[2].strip()
                    if marker and expected in body:
                        result = f'{body}\n\nUser instruction: {request["instruction"]}'
        elif key is not None:
            result = build_skill_invocation_message(
                key, user_instruction=request["instruction"], task_id=request["sessionId"],
            )

print(json.dumps(result, ensure_ascii=False))
