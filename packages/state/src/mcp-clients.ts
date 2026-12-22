import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { eventIdSchema, workspaceIdSchema } from "@praxis/contracts";
import type { EventId, WorkspaceId } from "@praxis/contracts";

export type McpPermission = "read" | "execute" | "approve" | "admin";
export interface McpClient {
  id: string; name: string; workspaceId: WorkspaceId; code: string; version: number;
  status: "pending" | "granted" | "revoked"; permissions: McpPermission[]; requested: McpPermission[];
  expiresAt: number; maxRequests: number; used: number;
}
export interface McpClientGrant { permissions: McpPermission[]; expiresAt: number; maxRequests: number }
export type McpClientNote = "refused" | "approved" | "denied" | "inspected";
export interface McpClientAudit { time: number; clientId: string; version: number; event: "pair" | "grant" | "revoke" | "bind" | "desktop_request" | McpClientNote; requestId?: EventId }

const validPermissions: readonly string[] = ["read", "execute", "approve", "admin"];
function permissions(value: unknown, nonempty = false): McpPermission[] {
  if (!Array.isArray(value) || value.length > 4 || (nonempty && !value.length) ||
      value.some(p => typeof p !== "string" || !validPermissions.includes(p)) || new Set(value).size !== value.length) {
    throw new Error("Invalid MCP permissions");
  }
  return [...value].sort() as McpPermission[];
}
function digest(value: string) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw new Error("Invalid client digest");
  return value;
}
function identifier(value: string) {
  if (typeof value !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value)) throw new Error("Invalid client id");
  return value;
}
function rowClient(row: Record<string, unknown>): McpClient {
  return { id: String(row.id), name: String(row.name), workspaceId: workspaceIdSchema.parse(row.workspace), code: String(row.code),
    version: Number(row.version), status: row.status as McpClient["status"], permissions: JSON.parse(String(row.permissions)),
    requested: JSON.parse(String(row.requested)), expiresAt: Number(row.expires_at), maxRequests: Number(row.max_requests), used: Number(row.used) };
}
export function initializeMcpClients(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS mcp_clients (
    id TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE, name TEXT NOT NULL, workspace TEXT NOT NULL REFERENCES workspace_registry(id),
    code TEXT NOT NULL, version INTEGER NOT NULL, status TEXT NOT NULL, permissions TEXT NOT NULL, requested TEXT NOT NULL,
    expires_at INTEGER NOT NULL, max_requests INTEGER NOT NULL, used INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS mcp_client_bindings (
    request TEXT PRIMARY KEY, workspace TEXT NOT NULL, client TEXT NOT NULL REFERENCES mcp_clients(id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS mcp_client_audit (
    sequence INTEGER PRIMARY KEY, workspace TEXT NOT NULL, time INTEGER NOT NULL, client TEXT NOT NULL,
    version INTEGER NOT NULL, event TEXT NOT NULL, request TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS mcp_client_audit_workspace ON mcp_client_audit(workspace, sequence DESC)`);
}
export class McpClients {
  constructor(private readonly db: DatabaseSync, private readonly transaction: <T>(fn: () => T) => T,
    private readonly requireSelected: (workspace: WorkspaceId) => unknown) {}
  private selected(workspace: WorkspaceId) { this.requireSelected(workspaceIdSchema.parse(workspace)); }
  private get(id: string): McpClient | undefined {
    const row = this.db.prepare("SELECT id,name,workspace,code,version,status,permissions,requested,expires_at,max_requests,used FROM mcp_clients WHERE id=?").get(identifier(id));
    return row && rowClient(row);
  }
  private append(workspace: WorkspaceId, client: McpClient, event: McpClientAudit["event"], request?: EventId) {
    this.db.prepare("INSERT INTO mcp_client_audit(workspace,time,client,version,event,request) VALUES(?,?,?,?,?,?)")
      .run(workspace, Date.now(), client.id, client.version, event, request ?? null);
  }
  pair(workspace: WorkspaceId, key: string, name: string, requested: McpPermission[]): McpClient {
    digest(key);
    if (typeof name !== "string" || !/^[\x20-\x7e]{1,64}$/.test(name) || !name.trim()) throw new Error("Invalid client label");
    const scopes = permissions(requested);
    return this.transaction(() => {
      this.selected(workspace);
      const existing = this.db.prepare("SELECT id,name,workspace,code,version,status,permissions,requested,expires_at,max_requests,used FROM mcp_clients WHERE digest=?").get(key);
      if (existing) {
        const client = rowClient(existing);
        if (client.workspaceId !== workspace || client.name !== name || client.status === "revoked") throw new Error("Client pairing conflict");
        if (JSON.stringify(client.requested) !== JSON.stringify(scopes)) {
          this.db.prepare("UPDATE mcp_clients SET requested=?,status='pending',permissions='[]',expires_at=0,max_requests=0,used=0,version=version+1 WHERE id=?").run(JSON.stringify(scopes), client.id);
          const changed = this.get(client.id)!; this.append(workspace, changed, "pair"); return changed;
        }
        return client;
      }
      const id = randomUUID(), code = randomBytes(4).toString("hex");
      this.db.prepare("INSERT INTO mcp_clients VALUES(?,?,?,?,?,1,'pending','[]',?,0,0,0)").run(id, key, name, workspace, code, JSON.stringify(scopes));
      const client = this.get(id)!; this.append(workspace, client, "pair"); return client;
    });
  }
  find(key: string): McpClient | undefined {
    const row = this.db.prepare("SELECT id,name,workspace,code,version,status,permissions,requested,expires_at,max_requests,used FROM mcp_clients WHERE digest=?").get(digest(key));
    return row && rowClient(row);
  }
  list(workspace: WorkspaceId): McpClient[] {
    this.selected(workspace);
    return this.db.prepare("SELECT id,name,workspace,code,version,status,permissions,requested,expires_at,max_requests,used FROM mcp_clients WHERE workspace=? ORDER BY rowid").all(workspace).map(rowClient);
  }
  permitted(workspace: WorkspaceId, id: string, version: number, permission: McpPermission): boolean {
    this.selected(workspace);
    const client = this.get(id);
    return client?.workspaceId === workspace && client.version === version && client.status === "granted" &&
      client.expiresAt > Date.now() && client.permissions.includes(permission);
  }
  update(workspace: WorkspaceId, id: string, version: number, grant: McpClientGrant | null): McpClient {
    if (!Number.isSafeInteger(version) || version < 1) throw new Error("Invalid client version");
    const scopes = grant === null ? [] : permissions(grant?.permissions, true);
    if (grant !== null && (!Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= Date.now() || grant.expiresAt > Date.now() + 30 * 86400000 ||
      !Number.isSafeInteger(grant.maxRequests) || grant.maxRequests < 1 || grant.maxRequests > 1000)) throw new Error("Invalid client grant");
    return this.transaction(() => {
      this.selected(workspace);
      const client = this.get(id);
      if (!client || client.workspaceId !== workspace || client.status === "revoked" || client.version !== version) throw new Error("Client grant conflict");
      if (grant !== null && (grant.expiresAt <= Date.now() || grant.expiresAt > Date.now() + 30 * 86400000)) throw new Error("Invalid client expiry");
      this.db.prepare("UPDATE mcp_clients SET status=?,permissions=?,expires_at=?,max_requests=?,used=0,version=version+1 WHERE id=?")
        .run(grant === null ? "revoked" : "granted", JSON.stringify(scopes), grant?.expiresAt ?? 0, grant?.maxRequests ?? 0, id);
      const changed = this.get(id)!; this.append(workspace, changed, grant === null ? "revoke" : "grant"); return changed;
    });
  }
  desktopRequester(workspace: WorkspaceId, id: string, version: number) {
    this.selected(workspace);
    const client = this.get(id);
    if (!client || client.workspaceId !== workspace || client.version !== version || client.status !== "granted" ||
        client.expiresAt <= Date.now() || !client.permissions.includes("read") || !client.permissions.includes("execute") ||
        !/^[\x20-\x7e]{1,64}$/.test(client.name) || !client.name.trim()) return;
    const prefix = id.slice(0, 8);
    const collision = this.db.prepare("SELECT 1 FROM mcp_clients WHERE id GLOB ? AND id != ? AND workspace = ? LIMIT 1")
      .get(prefix + "*", id, workspace);
    return { name: client.name, reference: collision ? id : prefix };
  }
  consumeDesktopRequest(workspace: WorkspaceId, id: string, version: number): boolean {
    if (!this.db.isTransaction) throw new Error("Desktop review requires a transaction");
    if (!this.permitted(workspace, id, version, "execute")) return false;
    const updated = this.db.prepare("UPDATE mcp_clients SET used=used+1 WHERE id=? AND used < max_requests").run(id);
    if (!updated.changes) return false;
    this.append(workspace, this.get(id)!, "desktop_request");
    return true;
  }
  bind(workspace: WorkspaceId, request: EventId, id: string, version: number): void {
    if (!this.db.isTransaction) throw new Error("MCP binding requires a transaction");
    this.selected(workspace); eventIdSchema.parse(request);
    const client = this.get(id);
    if (!client || client.workspaceId !== workspace || client.version !== version || client.status !== "granted" ||
      client.expiresAt <= Date.now() || !client.permissions.includes("execute") || client.used >= client.maxRequests) throw new Error("Client is not authorized");
    this.db.prepare("INSERT INTO mcp_client_bindings(request,workspace,client) VALUES(?,?,?)").run(request, workspace, id);
    this.db.prepare("UPDATE mcp_clients SET used=used+1 WHERE id=?").run(id);
    this.append(workspace, this.get(id)!, "bind", request);
  }
  origin(workspace: WorkspaceId, request: EventId): string | undefined {
    this.selected(workspace); eventIdSchema.parse(request);
    const row = this.db.prepare("SELECT client FROM mcp_client_bindings WHERE workspace=? AND request=?").get(workspace, request);
    return row ? String(row.client) : undefined;
  }
  note(workspace: WorkspaceId, id: string, event: McpClientNote, request?: EventId): void {
    if (!["refused", "approved", "denied", "inspected"].includes(event)) throw new Error("Invalid audit event");
    if (request !== undefined) eventIdSchema.parse(request);
    this.transaction(() => {
      this.selected(workspace);
      const client = this.get(id);
      if (!client || client.workspaceId !== workspace) throw new Error("Unknown client");
      this.append(workspace, client, event, request);
    });
  }
  audit(workspace: WorkspaceId): McpClientAudit[] {
    this.selected(workspace);
    return this.db.prepare("SELECT time,client,version,event,request FROM mcp_client_audit WHERE workspace=? ORDER BY sequence DESC LIMIT 100").all(workspace)
      .map(row => ({ time: Number(row.time), clientId: String(row.client), version: Number(row.version), event: row.event as McpClientAudit["event"],
        ...(row.request === null ? {} : { requestId: eventIdSchema.parse(row.request) }) }));
  }
}
