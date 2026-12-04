import { Component, computed, DestroyRef, effect, inject, input, output, signal, untracked } from "@angular/core";
import type { Signal } from "@angular/core";
import type { DiscoveryReport, DiscoveryIssueReason, RegisteredRepository, RepositoryCandidate } from "../../../generated/desktop-ipc";
import { DesktopBridge } from "../../native/desktop-bridge.service";
import { WorkspaceOperatorService } from "../../native/workspace-operator.service";
import { ButtonAtom } from "../button/button-atom.component";

@Component({
  selector: "praxis-repository-discovery",
  imports: [ButtonAtom],
  templateUrl: "./repository-discovery-molecule.component.html",
  styleUrl: "./repository-discovery-molecule.component.css",
})
export class RepositoryDiscoveryMolecule {
  readonly workspaceId = input.required<string>();
  readonly initialRoot = input("");
  readonly defaultRoot = input("");
  readonly parentBusy = input<Signal<boolean>>();
  readonly rememberAgreement = input(false);
  readonly settled = output<void>();
  private readonly desktop = inject(DesktopBridge);
  private readonly operator = inject(WorkspaceOperatorService);
  private attempt = 0;
  private scanId: string | null = null;
  private scanWorkspace: string | null = null;
  private scanPending = false;
  protected readonly roots = signal([""]);
  private readonly restoredAgreement = signal<string[] | null>(null);
  protected readonly canResumeSearch = computed(() => {
    const saved = this.restoredAgreement();
    return !!saved && saved.length === this.agreed().length && saved.every((path, index) => this.agreed()[index] === path);
  });
  protected readonly agreed = computed(() => [...new Set(this.roots().filter(path => path.trim()))]);
  protected readonly suggestions = computed(() => {
    const workspace = this.initialRoot().replace(/[\\/]+$/, "");
    const parent = workspace.slice(0, Math.max(0, workspace.lastIndexOf("/"), workspace.lastIndexOf("\\")));
    const known = this.repositories().flatMap(repo => repo.checkouts.map(checkout => checkout.path));
    return [...new Set([this.defaultRoot(), parent, ...known])].filter(path => path && !this.agreed().includes(path)
      && !/^(?:[a-z]:[\\/]*|[\\/]+)$/i.test(path) && !/^[\\/]{2}/.test(path));
  });
  protected include(path: string): void {
    if (!this.disabled() && this.suggestions().includes(path) && this.agreed().length < 4) this.roots.set([...this.agreed(), path]);
  }
  protected readonly busy = signal<"loading" | "picking" | "scanning" | "cancelling" | "saving" | null>(null);
  readonly working = computed(() => this.busy() !== null);
  protected readonly disabled = computed(() => this.parentBusy()?.() === true || this.working());
  protected readonly notice = signal("");
  protected readonly report = signal<DiscoveryReport | null>(null);
  protected readonly counts = computed(() => {
    const candidates = this.report()?.candidates ?? [];
    if (candidates.some(candidate => candidate.alreadyRegistered == null)) return null;
    const registered = candidates.filter(candidate => candidate.alreadyRegistered).length;
    return { found: candidates.length - registered, registered };
  });
  protected readonly selected = signal(new Set<string>());
  protected readonly aliases = signal(new Map<string, string>());
  protected readonly repositories = signal<RegisteredRepository[]>([]);
  protected readonly reasons: Record<DiscoveryIssueReason, string> = {
    outside_scope: "Git metadata is outside the selected folders", unavailable: "Could not read this location",
    invalid_metadata: "Git metadata is invalid or unsupported", redirected: "Redirected folder or file",
    limit: "Scan limit reached", generated: "Generated folder", managed: "Praxis-managed folder",
    unsupported_path: "Choose a local, absolute folder path",
  };

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.attempt += 1;
      this.discardScan();
    });
    effect(() => {
      const id = this.workspaceId();
      untracked(() => {
        this.attempt += 1;
        this.discardScan();
        this.report.set(null);
        const saved = this.readAgreement(id);
        this.roots.set(saved ?? [this.initialRoot()]);
        this.restoredAgreement.set(saved);
        this.repositories.set([]);
        this.selected.set(new Set());
        this.aliases.set(new Map());
        void this.load(id);
      });
    });
  }

  private discardScan(): void {
    const scanId = this.scanId;
    const id = this.scanWorkspace;
    this.scanId = null;
    this.scanWorkspace = null;
    this.scanPending = false;
    if (id && scanId) void this.desktop.workspaceRepositoryDiscovery({ action: "cancel", data: { id, scanId } }).catch(() => undefined);
  }

  private current(attempt: number, id: string): boolean {
    return this.attempt === attempt && this.workspaceId() === id && this.operator.canRead("workspaces");
  }

  private agreementKey(id: string): string {
    return `praxis.enrollment-search.v1.${id}`;
  }

  private readAgreement(id: string): string[] | null {
    if (!this.rememberAgreement()) return null;
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(this.agreementKey(id)) ?? "null");
      return Array.isArray(saved) && saved.length > 0 && saved.length <= 4 &&
        saved.every((path) => typeof path === "string" && path.trim().length > 0 && path.length <= 800) ? saved : null;
    } catch { return null; }
  }

  forgetAgreement(): void {
    if (!this.rememberAgreement()) return;
    try { localStorage.removeItem(this.agreementKey(this.workspaceId())); } catch { /* The settled registry remains authoritative. */ }
    this.restoredAgreement.set(null);
  }

  private async load(id: string): Promise<void> {
    const attempt = this.attempt;
    this.busy.set("loading");
    this.notice.set("");
    try {
      const result = await this.desktop.workspaceRepositoryDiscovery({ action: "read", data: { id } });
      if (!this.current(attempt, id)) return;
      if (result.status === "ok" && result.data.stage === "registry") this.repositories.set(result.data.data.repositories);
      else this.notice.set("Registered repositories could not be loaded.");
    } catch {
      if (this.current(attempt, id)) this.notice.set("Registered repositories could not be loaded.");
    } finally {
      if (attempt === this.attempt) this.busy.set(null);
    }
  }

  protected setRoot(index: number, path: string): void {
    if (this.disabled()) return;
    this.updateRoot(index, path);
  }

  private updateRoot(index: number, path: string): void {
    this.roots.update((values) => values.map((value, field) => field === index ? path : value));
  }

  protected addRoot(): void {
    if (!this.disabled() && this.roots().length < 4) this.roots.update((values) => [...values, ""]);
  }

  protected async pickRoot(index: number): Promise<void> {
    if (this.disabled()) return;
    const id = this.workspaceId();
    const attempt = ++this.attempt;
    this.busy.set("picking");
    try {
      const picked = await this.desktop.pickWorkspaceRoot(this.roots()[index] || null);
      if (!this.current(attempt, id)) return;
      if (picked.status === "ok" && picked.data) this.updateRoot(index, picked.data);
      if (picked.status === "error") this.notice.set(picked.error.message);
    } catch {
      if (this.current(attempt, id)) this.notice.set("The folder picker is unavailable.");
    } finally {
      if (attempt === this.attempt) this.busy.set(null);
    }
  }

  protected async scan(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    await this.runScan(this.agreed());
  }

  protected async retry(root: string): Promise<void> {
    if (this.scanId && this.report()?.retryableRoots?.includes(root)) await this.runScan([root], this.scanId);
  }

  private async runScan(roots: string[], continuation?: string): Promise<void> {
    if (this.disabled()) return;
    if (!roots.length) {
      this.notice.set("Enter or choose a folder to scan, or defer discovery to continue later.");
      return;
    }
    const attempt = ++this.attempt;
    const id = this.workspaceId();
    const scanId = continuation ?? crypto.randomUUID();
    this.scanId = scanId;
    this.scanWorkspace = id;
    this.scanPending = true;
    if (!continuation) {
      this.restoredAgreement.set(null);
      this.report.set(null);
      this.selected.set(new Set());
      this.aliases.set(new Map());
    }
    this.busy.set("scanning");
    this.notice.set("Scanning the selected folders…");
    try {
      if (!continuation && this.rememberAgreement()) localStorage.setItem(this.agreementKey(id), JSON.stringify(roots));
      const result = await this.desktop.workspaceRepositoryDiscovery({ action: "scan", data: { id, scanId, roots } });
      if (!this.current(attempt, id)) return;
      if (result.status === "ok" && result.data.stage === "report" && !result.data.data.cancelled) {
        this.report.set(result.data.data);
        this.notice.set(result.data.data.partial ? "Scan finished with partial coverage." : "Scan finished.");
      } else this.notice.set(result.status === "error" ? result.error.message : "The scan was cancelled.");
    } catch {
      if (this.current(attempt, id)) this.notice.set("Repository discovery is unavailable. Try again.");
    } finally {
      if (attempt === this.attempt) {
        this.scanPending = false;
        if (this.busy() !== "cancelling") this.busy.set(null);
      }
    }
  }

  protected async cancel(): Promise<void> {
    const id = this.scanWorkspace;
    const scanId = this.scanId;
    if (!id || !scanId || this.busy() !== "scanning") return;
    const attempt = this.attempt;
    let cancelled = false;
    this.busy.set("cancelling");
    try {
      const result = await this.desktop.workspaceRepositoryDiscovery({ action: "cancel", data: { id, scanId } });
      if (!this.current(attempt, id)) return;
      if (result.status === "ok" && result.data.stage === "cancellation" && result.data.data.cancelled) {
        cancelled = true;
        this.notice.set("The scan was cancelled.");
      } else {
        this.notice.set(result.status === "error" ? result.error.message : "Cancellation could not be confirmed.");
      }
    } catch {
      if (this.current(attempt, id)) this.notice.set("Cancellation could not be confirmed. Scan again when the current request finishes.");
    } finally {
      if (attempt === this.attempt) {
        if (cancelled) {
          this.attempt += 1;
          this.scanId = null;
          this.scanWorkspace = null;
          this.scanPending = false;
          this.report.set(null);
        }
        this.busy.set(this.scanPending ? "scanning" : null);
      }
    }
  }

  protected toggle(candidate: RepositoryCandidate, checked: boolean): void {
    if (this.disabled()) return;
    this.selected.update((previous) => {
      const choices = new Set(previous);
      if (checked) choices.add(candidate.key);
      else choices.delete(candidate.key);
      return choices;
    });
    if (checked && !this.aliases().has(candidate.group)) this.setAlias(candidate.group, candidate.alias ?? candidate.label);
  }

  protected setAlias(group: string, alias: string): void {
    if (this.disabled()) return;
    this.aliases.update((previous) => new Map(previous).set(group, alias));
  }

  protected async register(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const scanId = this.scanId;
    const report = this.report();
    if (this.disabled() || !scanId || !report) return;
    const entries = report.candidates.filter(({ key }) => this.selected().has(key))
      .map(({ key, group }) => ({ candidate: key, alias: this.aliases().get(group)?.trim() ?? "" }));
    if (!entries.length || entries.length > 24 || entries.some(({ alias }) => !alias)) {
      this.notice.set("Select up to 24 checkouts and enter an alias for each repository.");
      return;
    }
    const id = this.workspaceId();
    const attempt = ++this.attempt;
    this.busy.set("saving");
    this.notice.set("Registering selected checkouts…");
    try {
      const result = await this.desktop.workspaceRepositoryDiscovery({ action: "register", data: { id, scanId, entries } });
      if (!this.current(attempt, id)) return;
      if (result.status === "ok" && result.data.stage === "registry") {
        this.repositories.set(result.data.data.repositories);
        this.report.set(null);
        this.notice.set("Selected checkouts are registered in place.");
        this.forgetAgreement();
        this.scanId = null;
        this.scanWorkspace = null;
        this.settled.emit();
      } else this.notice.set(result.status === "error" ? result.error.message : "Unable to register the selected checkouts.");
    } catch {
      if (this.current(attempt, id)) this.notice.set("Repository enrollment is unavailable. Try again.");
    } finally {
      if (attempt === this.attempt) this.busy.set(null);
    }
  }
}
