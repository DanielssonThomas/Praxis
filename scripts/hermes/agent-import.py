"""Run the pinned Hermes importer on bounded snapshots of reviewed agent setup."""

import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import tomllib
import types
from urllib.parse import urlsplit


MAX_FILE = 1_048_576
MAX_SKILL_FILES = 80
MAX_SKILL_BYTES = 2 * MAX_FILE
MAX_SKILLS = 12
MAX_SERVERS = 24
MAX_MEMORIES = 16
MAX_TEXT_BYTES = 256 * 1024
MAX_DIRECTORY_ENTRIES = 256
AGENTS = {"codex": "codex", "claudeCode": "claude-code"}
SAFE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}\Z")
SECRET_TEXT = re.compile(r"(?i)(?:sk-(?:ant-|proj-|svcacct-)?[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9]{8,}|xox[baprs]-[a-z0-9-]{8,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+|bearer\s+\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----)")
SECRET_ASSIGNMENT = re.compile(r"(?im)^\s*[A-Z0-9_]*(?:TOKEN|API_KEY|SECRET|PASSWORD|PRIVATE_KEY)\s*=\s*[\x27\x22]?[^\s\x24{<]+")
SECRET_OPTION = re.compile(r"(?i)(?:token|secret|password|credential|(?:api|access|client)[_-]?key|authorization)")
CREDENTIAL_FILE = re.compile(r"(?i)(?:\.env(?:\..*)?|.*(?:auth|credential|token|keyring)s?\.json|.*\.(?:pem|pfx|p12|key))\Z")


class Unsupported(Exception):
    pass


def pinned_importer(vendor):
    package = types.ModuleType("praxis_pinned_importer")
    package.__path__ = [str(vendor)]
    sys.modules[package.__name__] = package

    # Setup supplies only projected names and memory limits from real profiles. The
    # importer reads and writes JSON, valid YAML, inside its owned scratch profile.
    hermes = types.ModuleType("hermes_cli")
    config = types.ModuleType("hermes_cli.config")

    def read_config(path):
        return json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}

    def write_config(path, value):
        path.write_text(json.dumps(value), encoding="utf-8")

    config.require_readable_config_before_write = read_config
    config.atomic_config_replace = write_config
    sys.modules["hermes_cli"] = hermes
    sys.modules["hermes_cli.config"] = config
    from praxis_pinned_importer import importer
    return importer


def info_at(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if (getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT or
            stat.S_ISLNK(info.st_mode) or path.resolve() != path):
        raise Unsupported()
    return info


def read_bounded(path, limit=MAX_FILE):
    info = info_at(path)
    if info is None:
        return None
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit:
        raise Unsupported()
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0))
    with os.fdopen(fd, "rb") as stream:
        opened = os.fstat(stream.fileno())
        latest = info_at(path)
        if latest is None or not os.path.samestat(info, opened) or not os.path.samestat(latest, opened):
            raise Unsupported()
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise Unsupported()
    return data


def children(path):
    info = info_at(path)
    if info is None:
        return []
    if not stat.S_ISDIR(info.st_mode):
        raise Unsupported()
    with os.scandir(path) as entries:
        found = []
        for entry in entries:
            if len(found) >= MAX_DIRECTORY_ENTRIES:
                raise Unsupported()
            found.append(path / entry.name)
    return sorted(found, key=lambda child: (child.name.casefold(), child.name))


def safe_name(name):
    return isinstance(name, str) and SAFE_NAME.fullmatch(name) and not SECRET_TEXT.search(name)


def safe_text(data):
    text = data.decode("utf-8-sig")
    if SECRET_TEXT.search(text) or SECRET_ASSIGNMENT.search(text):
        raise Unsupported()
    return text


def hash_json(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=True).encode()).hexdigest()


def read_mapping(path, parse):
    data = read_bounded(path)
    if data is None:
        return {}
    # Configuration may contain secrets. Only the projected fields escape this call site.
    parsed = parse(data.decode("utf-8-sig"))
    if not isinstance(parsed, dict):
        raise Unsupported()
    return parsed


def project_server(server):
    if not isinstance(server, dict):
        raise Unsupported()
    if server.get("enabled") is False:
        raise Unsupported()
    transport = server.get("type") or server.get("transport")
    if transport is not None and transport not in ("stdio", "http", "streamable-http"):
        raise Unsupported()
    url = server.get("url")
    command = server.get("command")
    auth = None
    if server.get("headers") or server.get("http_headers") or server.get("env_http_headers") or server.get("env"):
        auth = "credentials"
    if server.get("bearer_token_env_var"):
        auth = "credentials"
    if url and (server.get("oauth") or server.get("auth") == "oauth"):
        auth = "oauth"
    result = {}
    if isinstance(url, str):
        parsed = urlsplit(url)
        if (parsed.scheme not in ("https", "http") or not parsed.hostname or parsed.username or parsed.password or
                (parsed.scheme == "http" and parsed.hostname not in ("127.0.0.1", "::1", "localhost")) or
                parsed.query or parsed.fragment or SECRET_TEXT.search(url) or len(url) > 1024):
            raise Unsupported()
        result["url"] = url
    if isinstance(command, str):
        if not command or len(command) > 260 or SECRET_TEXT.search(command) or any(c in command for c in "\r\n=&?"):
            raise Unsupported()
        result["command"] = command
        args = server.get("args", [])
        if (not isinstance(args, list) or len(args) > 32 or
                any(not isinstance(arg, str) or len(arg) > 512 or SECRET_TEXT.search(arg) or
                    SECRET_OPTION.search(arg) or any(c in arg for c in "\r\n=&?") for arg in args)):
            raise Unsupported()
        if args:
            result["args"] = args
        cwd = server.get("cwd")
        if isinstance(cwd, str) and len(cwd) <= 260 and not SECRET_TEXT.search(cwd):
            result["cwd"] = cwd
    if (len({"command", "url"}.intersection(result)) != 1 or
            (transport == "stdio" and "command" not in result) or
            (transport in ("http", "streamable-http") and "url" not in result)):
        raise Unsupported()
    return result, auth


def snapshot_skill(source, destination):
    files = []
    total = 0

    def visit(path, depth=0):
        nonlocal total
        if depth > 8:
            raise Unsupported()
        for child in children(path):
            if child.name.startswith(".") or CREDENTIAL_FILE.fullmatch(child.name):
                raise Unsupported()
            info = info_at(child)
            if info is None:
                raise Unsupported()
            if stat.S_ISDIR(info.st_mode):
                visit(child, depth + 1)
                continue
            if len(files) >= MAX_SKILL_FILES:
                raise Unsupported()
            data = read_bounded(child)
            if data is None:
                raise Unsupported()
            total += len(data)
            text = data.decode("utf-8", errors="ignore")
            if total > MAX_SKILL_BYTES or SECRET_TEXT.search(text) or SECRET_ASSIGNMENT.search(text):
                raise Unsupported()
            files.append((child.relative_to(source), data))

    visit(source)
    if not any(path == Path("SKILL.md") for path, _ in files):
        raise Unsupported()
    fingerprint = []
    for path, data in files:
        dest = destination / path
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data)
        fingerprint.append([path.as_posix(), hashlib.sha256(data).hexdigest()])
    return fingerprint


def preview_target(target, agent, item, artefact, session_dir, importer, claimed_servers):
    ident = hash_json([item["id"], target["role"], target["name"]])[:24]
    role = target["role"]
    row = {"id": ident, "role": role, "profile": target["name"], "status": "eligible", "reason": None}
    kind = item["kind"]
    if artefact is None:
        row.update(status="unsupported", reason=item["reason"])
    elif role == "worker" and kind != "skill":
        row.update(status="unsupported", reason="This worker uses scoped Praxis tools and curated instructions.")
    elif target["blocked"]:
        row.update(status="conflict", reason="Praxis could not safely read this Hermes profile.")
    elif kind == "mcp":
        if item["name"].casefold() in claimed_servers:
            row.update(status="conflict", reason="An MCP server with this name is already in this profile or another source.")
        else:
            report = importer.AgentImporter(AGENTS[agent], session_dir, session_dir, execute=False)
            report.import_mcp_servers({item["name"]: artefact["server"]}, kind="mcp-servers")
            if not any(entry["status"] == "imported" for entry in report.items):
                row.update(status="unsupported", reason="Hermes cannot import this server definition.")
            else:
                claimed_servers.add(item["name"].casefold())
                if artefact["authorization"]:
                    row["reason"] = "This server requires separate authorization before it can connect."
    elif kind == "skill" and item["name"].casefold().startswith("praxis-"):
        row.update(status="conflict", reason="Praxis reserves this skill name.")
    elif kind == "skill":
        try:
            target_path = Path(target["path"])
            category = target_path / "skills" / artefact["category"]
            if any(path.name.casefold() == item["name"].casefold() for path in children(category)):
                row.update(status="conflict", reason="A skill with this name is already in this profile.")
            else:
                report = importer.AgentImporter(AGENTS[agent], session_dir, target_path, execute=False)
                report.import_skills(Path(artefact["directory"]).parent)
                if not any(entry["status"] == "imported" for entry in report.items):
                    row.update(status="unsupported", reason="Hermes cannot import this skill.")
        except (OSError, Unsupported):
            row.update(status="conflict", reason="Praxis could not safely read the profile skill directory.")
    elif kind in ("memory", "instructions"):
        target_memory = Path(target["path"]) / "memories" / "MEMORY.md"
        try:
            memory = read_bounded(target_memory)
            existing_file = session_dir / "memories" / "MEMORY.md"
            if memory is not None:
                existing_file.parent.mkdir(exist_ok=True)
                existing_file.write_bytes(memory)
            report = importer.AgentImporter(AGENTS[agent], session_dir, session_dir, execute=False)
            report.merge_memory_entries(kind, None, existing_file, artefact["entries"])
            if not any(entry["status"] == "imported" for entry in report.items):
                row.update(status="conflict", reason="The profile already has these entries or reached its memory limit.")
        except (OSError, Unsupported):
            row.update(status="conflict", reason="Praxis could not safely read the profile memory.")
    return row


class Preview:
    def __init__(self, targets, snapshot, importer):
        self.targets = targets
        self.snapshot = snapshot
        self.importer = importer
        self.plan = {}
        self.fingerprints = []
        self.claimed = {target["role"]: {name.casefold() for name in target.get("servers", [])}
                        for target in targets}
        self.scratch = snapshot / "preview"
        self.scratch.mkdir()
        (self.scratch / "config.yaml").write_text(json.dumps({
            "memory": {"memory_char_limit": next(
                (target.get("memoryLimit", 2200) for target in targets if target["role"] == "manager"), 2200)}
        }), encoding="utf-8")

    def add(self, items, agent, kind, name, key, artefact=None, reason=None, identity=None):
        item = {"id": hash_json([agent, kind, key])[:24], "kind": kind, "name": name, "reason": reason}
        rows = [preview_target(target, agent, item, artefact, self.scratch, self.importer,
                               self.claimed[target["role"]]) for target in self.targets]
        self.fingerprints.append([item["id"], identity])
        item.pop("reason")
        items.append({**item, "targets": rows})
        for row, target in zip(rows, self.targets):
            if artefact is not None and row["status"] in ("eligible", "conflict"):
                self.plan[row["id"]] = {
                    "id": row["id"], "agent": agent, "kind": kind, "name": name, "role": row["role"],
                    "targetPath": target["path"], "authorization": artefact.get("authorization"),
                    "artifact": {key: value for key, value in artefact.items() if key != "authorization"},
                }

    def text(self, items, agent, paths, kind, label):
        if not paths:
            return
        try:
            entries = []
            fingerprints = []
            total = 0
            for path in paths:
                data = read_bounded(path)
                if data is not None:
                    total += len(data)
                    if total > MAX_TEXT_BYTES:
                        raise Unsupported()
                    entries.extend(self.importer.extract_markdown_entries(safe_text(data)))
                    fingerprints.append([path.name, hashlib.sha256(data).hexdigest()])
            if entries:
                self.add(items, agent, kind, label, kind, {"entries": entries}, identity=fingerprints)
        except (OSError, Unsupported, UnicodeError):
            self.add(items, agent, kind, label, kind, reason="Praxis could not safely read these entries.")

    def skills(self, items, agent, source):
        try:
            directories = [folder for folder in children(source / "skills") if not folder.name.startswith(".")]
            if len(directories) > MAX_SKILLS:
                raise Unsupported()
        except (OSError, Unsupported):
            self.add(items, agent, "skill", "Skills", "skills", reason="This skill directory exceeds the scan limits or is redirected.")
            return
        for index, skill in enumerate(directories):
            key = hash_json(skill.name)
            try:
                if not safe_name(skill.name):
                    raise Unsupported()
                if info_at(skill / "SKILL.md") is None:
                    continue
                category = AGENTS[agent] + "-imports"
                directory = self.snapshot / "source-skills" / hash_json([agent, key]) / skill.name
                fingerprint = snapshot_skill(skill, directory)
                self.add(items, agent, "skill", skill.name, key,
                         {"category": category, "directory": str(directory)}, identity=fingerprint)
            except (OSError, Unsupported):
                label = skill.name if safe_name(skill.name) else "Skill " + str(index + 1)
                self.add(items, agent, "skill", label, key,
                         reason="This skill contains a redirected, credential, or oversized file.")

    def servers(self, items, agent, source):
        try:
            if agent == "codex":
                settings = read_mapping(source / "config.toml", tomllib.loads)
                servers = settings.get("mcp_servers", {})
                permissions = settings.get("approval_policy") is not None
            else:
                settings = read_mapping(source / "settings.json", json.loads)
                companion = read_mapping(source.parent / ".claude.json", json.loads)
                servers = {**settings.get("mcpServers", {}), **companion.get("mcpServers", {})}
                permissions = bool(settings.get("permissions"))
            if not isinstance(servers, dict) or len(servers) > MAX_SERVERS:
                raise Unsupported()
        except (OSError, Unsupported, ValueError, TypeError):
            self.add(items, agent, "settings", "Agent settings", "settings",
                     reason="Praxis could not safely read the MCP definitions in this configuration.")
            return
        if permissions:
            self.add(items, agent, "settings", "Command permissions", "settings",
                     reason="Praxis manages command permissions.")
        for index, (name, server) in enumerate(sorted(servers.items())):
            key = hash_json(name)
            try:
                if not safe_name(name):
                    raise Unsupported()
                definition, auth = project_server(server)
                self.add(items, agent, "mcp", name, key, {"server": definition, "authorization": auth},
                         identity=hash_json([definition, auth]))
            except (Unsupported, ValueError):
                label = name if safe_name(name) else "MCP server " + str(index + 1)
                self.add(items, agent, "mcp", label, key,
                         reason="This server is disabled or uses a transport, credentials, or arguments that Praxis cannot transfer safely.")

    def discover(self, configured_sources):
        sources = []
        for source_input in configured_sources:
            agent, source = source_input["agent"], Path(source_input["path"])
            items = []
            try:
                info = info_at(source)
                if info is None:
                    continue
                if not stat.S_ISDIR(info.st_mode):
                    raise Unsupported()
                self.fingerprints.append([agent, hash_json(str(source))])
                self.servers(items, agent, source)
                self.skills(items, agent, source)
                context_name = "AGENTS.md" if agent == "codex" else "CLAUDE.md"
                self.text(items, agent, [source / context_name], "instructions", "Instructions")
                if agent == "codex":
                    memory = [path for path in children(source / "memories") if path.suffix.lower() == ".md"]
                    if len(memory) > MAX_MEMORIES:
                        raise Unsupported()
                    self.text(items, agent, memory, "memory", "Memory")
                if agent == "claudeCode" and children(source / "commands"):
                    self.add(items, agent, "settings", "Slash commands", "commands",
                             reason="Claude Code slash commands have no direct Hermes equivalent.")
            except (OSError, Unsupported):
                self.add(items, agent, "settings", "Source setup", "source",
                         reason="Part of this source is redirected, unreadable, or exceeds the scan limits.")
            sources.append({"id": agent, "items": items})
        return sources


def materialize_item(item, snapshot, scratch, importer):
    artifact = item["artifact"]
    scratch.mkdir(parents=True)
    adapter = importer.AgentImporter(AGENTS[item["agent"]], snapshot, scratch, execute=True)
    kind = item["kind"]
    if kind == "skill":
        adapter.import_skills(Path(artifact["directory"]).parent)
        artifact["directory"] = str(scratch / "skills" / artifact["category"] / item["name"])
    elif kind == "mcp":
        adapter.import_mcp_servers({item["name"]: artifact["server"]}, kind="mcp-servers")
        config = json.loads((scratch / "config.yaml").read_text(encoding="utf-8"))
        artifact["server"] = config["mcp_servers"][item["name"]]
    else:
        entries = artifact["entries"]
        # Preserve the projection so PAX-6 can report overflow against the actual target budget.
        length = sum(len(entry) + len(importer.ENTRY_DELIMITER) for entry in entries) + 1
        config = {"memory": {"memory_char_limit": length}}
        (scratch / "config.yaml").write_text(json.dumps(config), encoding="utf-8")
        destination = scratch / "memories" / "MEMORY.md"
        adapter.merge_memory_entries(kind, None, destination, entries)
        artifact["entries"] = importer.parse_existing_memory_entries(destination)
    if not any(entry["status"] == "imported" for entry in adapter.items):
        raise Unsupported()


def materialize(snapshot, selected, importer):
    plan = json.loads((snapshot / "plan.json").read_text(encoding="utf-8"))
    results = []
    for ident in selected:
        item = plan[ident]
        try:
            materialize_item(item, snapshot, snapshot / "apply" / ident, importer)
        except (OSError, KeyError, Unsupported):
            item["artifact"] = None
            item["problem"] = "Hermes could not prepare this selected item."
        results.append(item)
    return {"artifacts": results}

def main():
    vendor, snapshot, request_path = map(Path, sys.argv[1:])
    request = json.loads(request_path.read_text(encoding="utf-8"))
    importer = pinned_importer(vendor)
    if request["selected"] is not None:
        return materialize(snapshot, request["selected"], importer)
    preview = Preview(request["targets"], snapshot, importer)
    sources = preview.discover(request["sources"])
    (snapshot / "plan.json").write_text(json.dumps(preview.plan), encoding="utf-8")
    return {"sources": sources, "fingerprints": preview.fingerprints, "problem": None}


if __name__ == "__main__":
    try:
        print(json.dumps(main(), ensure_ascii=True))
    except Exception:
        # Source-controlled parse errors can carry credentials or private paths.
        sys.exit(1)
