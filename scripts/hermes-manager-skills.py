"""Return the active profile's native skill metadata for Hermes versions with a broken Skills API."""
from contextlib import redirect_stdout
import json
import sys


with redirect_stdout(sys.stderr):
    from tools.skills_tool import skills_list

    result = json.loads(skills_list())

if result.get("success") is not True or not isinstance(result.get("skills"), list):
    raise RuntimeError("Hermes could not enumerate the Manager profile skills")

print(json.dumps([
    {"name": skill["name"], "description": skill.get("description")}
    for skill in result["skills"]
], ensure_ascii=False))
