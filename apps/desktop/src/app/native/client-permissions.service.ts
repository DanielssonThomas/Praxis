import { effect, Injectable, inject, signal, untracked } from "@angular/core";
import type { McpClient, McpClientGrant } from "../../generated/desktop-ipc";
import { DesktopBridge } from "./desktop-bridge.service";
import { WorkspaceOperatorService } from "./workspace-operator.service";

const changed = "The workspace or permissions changed. Refresh connections and review again.";
const unavailable = "Praxis cannot verify access. Unlock the workspace in Settings, then refresh connections.";

@Injectable({ providedIn: "root" })
export class ClientPermissions {
  private readonly operator = inject(WorkspaceOperatorService);
  private readonly desktop = inject(DesktopBridge);
  private revision = 0;
  private reading = false;
  private workspaceId?: string;
  private readonly seen = new Set<string>();
  readonly workspace = signal("");
  readonly clients = signal<McpClient[]>([]);
  readonly selected = signal<McpClient | null>(null);
  readonly resolved = signal<McpClient | null>(null);
  readonly visible = signal(false);
  readonly saving = signal(false);
  readonly message = signal("");
  readonly receipt = signal("");
  private readonly access = this.operator.workspaceAccessRevision.asReadonly();

  constructor() {
    let access = this.access();
    effect(() => {
      // The scope can become managed after the first refresh. Observe the
      // connection even when canRead previously short-circuited on that scope.
      this.operator.managedReady();
      const current = this.access();
      if (current !== access || !this.operator.canRead("workspaces")) untracked(() => this.reset());
      access = current;
    });
  }

  open(): void {
    this.resolved.set(null);
    this.visible.set(true);
    this.selected.set(null);
    this.receipt.set("");
    void this.refresh(false);
  }

  close(): void {
    if (this.saving()) return;
    this.visible.set(false);
    this.selected.set(null);
    this.resolved.set(null);
    this.message.set("");
  }

  reset(): void {
    this.clear("");
    this.visible.set(false);
    this.receipt.set("");
    this.seen.clear();
  }

  private clear(reason: string): void {
    this.revision++;
    this.reading = false;
    this.selected.set(null);
    this.resolved.set(null);
    this.workspaceId = undefined;
    this.workspace.set("");
    this.clients.set([]);
    this.message.set(reason);
  }

  review(client: McpClient): void {
    if (this.saving() || !this.operator.canRead("workspaces") || client.status === "revoked" ||
        this.workspaceId !== client.workspaceId || !this.clients().includes(client)) return;
    this.seen.add(client.id + "/" + client.version);
    this.message.set("");
    this.selected.set(client);
    this.visible.set(true);
  }

  async refresh(auto: boolean): Promise<void> {
    if (this.saving() || this.reading || !this.desktop.available) return;
    if (!this.operator.canRead("workspaces")) { this.clear(unavailable); return; }
    const revision = ++this.revision;
    const access = this.access();
    const current = () => this.revision === revision && access === this.access() && this.operator.canRead("workspaces");
    this.reading = true;
    try {
      // Background review never unlocks the workspace or supplies a device credential.
      const registry = await this.desktop.readWorkspaceRegistry();
      const workspace = registry.status === "ok" ? registry.data.selected : null;
      if (!current()) return;
      if (!workspace) { this.clear(unavailable); return; }
      const result = await this.desktop.reviewMcpClients({ kind: "list", workspaceId: workspace.id });
      if (!current()) return;
      if (result.status !== "ok" || !result.data.clients || result.data.clients.some(c => c.workspaceId !== workspace.id)) {
        this.clear(unavailable);
        return;
      }
      const clients = result.data.clients;
      const selected = this.selected();
      const resolved = this.resolved();
      const previous = selected ?? resolved;
      if (previous) {
        const matches = clients.filter(c => c.id === previous.id);
        const next = matches[0];
        if (matches.length !== 1 || !next || next.workspaceId !== previous.workspaceId ||
            next.name !== previous.name || next.code !== previous.code ||
            next.requested.length !== previous.requested.length ||
            !next.requested.every((permission, index) => permission === previous.requested[index])) {
          this.clear(changed);
          return;
        }
        // Only a new, terminal pairing decision can retire an open prompt. Never
        // put a fresh approval or another client's controls under the pointer.
        if (next.version > previous.version && (selected?.status === "pending" || resolved) &&
            (next.status === "granted" || next.status === "revoked")) {
          this.clients.set([]);
          this.selected.set(null);
          this.resolved.set(next);
          this.message.set("");
          return;
        }
        if (next.version !== previous.version || next.status !== previous.status) {
          this.clear(changed);
          return;
        }
        if (resolved) return;
      }
      if (this.workspaceId && this.workspaceId !== workspace.id) this.receipt.set("");
      this.workspaceId = workspace.id;
      this.workspace.set(workspace.name);
      this.clients.set(clients);
      if (!auto || this.message() === unavailable) this.message.set("");
      if (!auto || this.visible()) return;
      const pending = clients.find(c => c.status === "pending" && !this.seen.has(c.id + "/" + c.version));
      if (pending) this.review(pending);
    } catch {
      if (current()) this.clear(unavailable);
    } finally {
      if (revision === this.revision) this.reading = false;
    }
  }

  async update(client: McpClient, grant: McpClientGrant | null): Promise<void> {
    if (this.saving() || this.selected() !== client || this.workspaceId !== client.workspaceId) return;
    if (!this.operator.canRead("workspaces")) { this.clear(unavailable); return; }
    const revision = ++this.revision;
    const access = this.access();
    this.reading = false;
    this.saving.set(true);
    this.receipt.set("");
    try {
      const result = await this.desktop.reviewMcpClients({ kind: "update", workspaceId: client.workspaceId,
        clientId: client.id, version: client.version, grant });
      if (revision !== this.revision || this.access() !== access || !this.operator.canRead("workspaces")) return;
      if (result.status !== "ok") {
        this.clear(result.error.code === "conflict" ? changed : unavailable);
        return;
      }
      const saved = result.data.client;
      if (!saved || saved.id !== client.id || saved.workspaceId !== client.workspaceId ||
          saved.version !== client.version + 1 || saved.status !== (grant ? "granted" : "revoked")) {
        this.clear(unavailable);
        return;
      }
      this.clients.update(all => all.map(c => c.id === client.id ? saved : c));
      this.receipt.set(client.name + (grant ? " permissions saved." :
        client.status === "pending" ? " request declined." : " access revoked."));
      this.selected.set(null);
      this.visible.set(false);
    } catch {
      if (revision === this.revision) this.clear(unavailable);
    } finally {
      this.saving.set(false);
    }
  }
}
