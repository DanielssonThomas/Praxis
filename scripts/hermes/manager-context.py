"""Read the latest provider measurement for one Praxis-owned Hermes session."""

import json
import re
import sys
from contextlib import redirect_stdout
from io import StringIO


def positive_tokens(value):
    return value if type(value) is int and 0 < value <= 0xFFFFFFFF else None


def model_capacity(route):
    from agent.model_metadata import (
        _resolve_codex_oauth_context_length_with_source,
        get_cached_context_length,
    )
    from agent.models_dev import lookup_models_dev_context
    from hermes_cli.config import get_custom_provider_context_length, load_config_readonly

    model, provider = route.model, route.billing_provider
    base_url = route.billing_base_url or ""
    config = load_config_readonly()
    selected = config.get("model")
    if isinstance(selected, dict) and (selected.get("default"), selected.get("provider")) == (model, provider):
        configured_url = selected.get("base_url") or ""
        if not configured_url or configured_url.rstrip("/") == base_url.rstrip("/"):
            if limit := positive_tokens(selected.get("context_length")):
                return limit, "configured"
    if limit := positive_tokens(get_custom_provider_context_length(model, base_url, config=config)):
        return limit, "configured"

    # Codex subscriptions may offer a different window than the direct API for the same slug.
    # Use Hermes' provider-specific offline estimate without reading the saved sign-in.
    if provider == "openai-codex":
        limit, _ = _resolve_codex_oauth_context_length_with_source(model)
    else:
        limit = get_cached_context_length(model, base_url) if base_url else None
        if not limit and provider:
            limit = lookup_models_dev_context(provider, model, allow_network=False)
    return positive_tokens(limit), "estimated"


def context(session_id):
    from hermes_constants import get_hermes_home
    from persistence import SessionId
    from persistence_assembly import open_persistence_reader

    if not re.fullmatch(r"praxis-[0-9a-f]{64}", session_id):
        return None
    home = get_hermes_home()
    database = home / "state.db"
    if not database.is_file() or database.is_symlink() or home.resolve() != home:
        return None

    with open_persistence_reader(home, patience_s=0.5) as store:
        root = SessionId(session_id)
        tip = store.lineage.resolve_resume_target(root)
        row = store.sessions.get(tip)
        if row is None:
            return None
        anchor = row.model_config.get("_usage_anchor")
        compacted = len(store.lineage.lineage(tip)) > 1 or store.usage.prompt_cache_generation(tip) > 0
        recent = store.usage.recent_route(tip)

    result = {"compacted": compacted} if compacted else {}
    if isinstance(anchor, dict) and (prompt := positive_tokens(anchor.get("prompt_tokens"))):
        # The saved anchor is one model request, including cache reads, plus its response.
        used = positive_tokens(prompt + (positive_tokens(anchor.get("completion_tokens")) or 0))
        if used is not None:
            result["usedTokens"] = used
    if recent and result.get("usedTokens") is not None:
        limit, source = model_capacity(recent.route)
        if limit is not None:
            result.update(capacityTokens=limit, capacitySource=source)
    return result or None


if __name__ == "__main__":
    try:
        with redirect_stdout(StringIO()):
            measurement = context(sys.argv[1]) if len(sys.argv) == 2 else None
    except Exception:
        # Optional telemetry must not spill configuration or fail the chat.
        measurement = None
    print(json.dumps(measurement))
