"""Report Hermes' Codex picker choices without taking possession of its sign-in."""

import json
import sys
from contextlib import redirect_stdout
from io import StringIO


def catalog():
    from agent.reasoning_effort import codex_supported_efforts
    from hermes_cli.models import _codex_catalog
    from hermes_cli.models_catalog_static import CuratedFallbackModels

    models = _codex_catalog("openai-codex", force_refresh=False)
    return {
        "live": not isinstance(models, CuratedFallbackModels),
        "models": [{"id": model, "efforts": codex_supported_efforts(model)} for model in models],
    }


def status():
    from hermes_cli.auth import get_provider_auth_state, read_credential_pool

    def saved(row):
        return isinstance(row, dict) and all(
            isinstance(row.get(key), str) and row[key].strip()
            for key in ("access_token", "refresh_token")
        )

    # Use Hermes' persisted-state readers. The full auth-status command can heal or reseed a pool.
    provider = "openai-codex"
    singleton = (get_provider_auth_state(provider) or {}).get("tokens")
    entries = read_credential_pool(provider)
    return {"signedIn": saved(singleton) or any(
        isinstance(row, dict) and row.get("auth_type") == "oauth" and saved(row) for row in entries
    )}


if __name__ == "__main__":
    # Hermes can print initialization notices. The parent receives only the model catalog.
    with redirect_stdout(StringIO()):
        result = status() if sys.argv[1:] == ["status"] else catalog()
    print(json.dumps(result))
