import { Injectable, computed, inject, signal } from "@angular/core";
import { DesktopBridge } from "../../app/native/desktop-bridge.service";
import type { OverviewPane, OverviewProjection, OverviewView, SessionControlRequest, WorkflowError } from "../../app/native/desktop-bridge.service";
import { WorkspaceOperatorService } from "../../app/native/workspace-operator.service";

@Injectable({ providedIn: "root" })
export class OverviewService {
  private readonly native = inject(DesktopBridge);
  private readonly access = inject(WorkspaceOperatorService);
  private readonly visible = signal(false);
  private revision = 0;
  private reading = false;
  private readonly operations = signal(0);
  private readonly drafts = signal(new Map<string, { key: string; text: string }>());
  readonly controlNotice = signal("");
  readonly projection = signal<OverviewProjection | null>(null);
  readonly manual = computed(() => {
    const data = this.projection();
    return data?.manual?.filter(item => !data.panes.some(pane => pane.session.id === item.sessionId)) ?? [];
  });
  readonly view = signal<OverviewView>("active");
  readonly views = [
    { id: "active", label: "Active", empty: "No active sessions." },
    { id: "attention", label: "Needs attention", empty: "No sessions need attention." },
    { id: "history", label: "History", empty: "No sessions in History yet." },
  ] as const;
  readonly unavailable = computed(() => {
    const sources = this.projection()?.sources;
    return [
      sources?.codex === "unavailable" && "Codex workers",
      sources?.worktrees === "unavailable" && "prepared worktrees",
    ].filter(Boolean).join(" and ");
  });
  readonly expanded = signal<string | null>(null);
  readonly notice = signal("");
  readonly saving = signal(false);
  readonly unlocked = signal(false);
  readonly unlocking = signal(false);
  readonly loadingPage = signal<number | null>(null);
  readonly paging = computed(() => this.loadingPage() !== null);
  readonly canUnlock = signal(this.native.available);
  readonly status = signal(this.native.available ? "Connecting to Overview…" : "The desktop worker connection is unavailable.");

  constructor() {
    this.access.connect("overview", {
      read: () => this.refresh(),
      unlock: () => this.unlocked() ? this.refresh() : this.unlock(""),
      disconnect: () => {
        ++this.revision;
        this.clearProjection();
        this.status.set("The desktop worker connection is unavailable.");
      },
    }, this.visible);
  }

  visit(visible: boolean): void {
    this.visible.set(visible);
    // A different workspace may be selected while the page is absent. Do not
    // render a cached draft on re-entry before a fresh authorized projection.
    if (!visible && this.drafts().size) {
      ++this.revision;
      this.loadingPage.set(null);
      this.expanded.set(null);
      this.projection.set(null);
    }
  }

  async unlock(token: string): Promise<void> {
    if (this.unlocking()) return;
    this.unlocking.set(true);
    this.access.beginUnlock("overview", token);
    const revision = ++this.revision;
    try {
      const result = await this.native.unlockOverview(token);
      if (revision !== this.revision) return;
      if (result.status === "error") this.failure(result.error);
      else if (this.access.acceptUnlock("overview", token)) this.accept(result.data, "active");
    } catch {
      if (revision === this.revision) this.failure(undefined);
    } finally {
      this.unlocking.set(false);
    }
  }

  async lock(): Promise<void> {
    if (this.unlocking()) return;
    this.access.lock("overview");
    this.unlocking.set(true);
    ++this.revision;
    this.clearProjection();
    this.status.set("Overview locked.");
    this.canUnlock.set(true);
    try {
      await this.native.lockOverview();
    } catch {
      this.failure(undefined);
    } finally {
      this.unlocking.set(false);
    }
  }

  async refresh(): Promise<void> {
    if (!this.access.canRead("overview") || (this.access.managedReady() && !this.unlocked())
      || this.reading || this.unlocking() || this.paging() || this.operations() > 0) return;
    this.reading = true;
    try {
      await this.read(this.projection()?.page.number ?? 1, this.revision);
    } finally {
      this.reading = false;
    }
  }

  readonly showJump = computed(() => (this.projection()?.page.count ?? 0) > 2 && !this.unavailable());
  readonly canJump = computed(() => this.showJump() && this.unlocked() && !this.unlocking() &&
    !this.paging() && !this.operations() && this.access.canRead("overview"));

  validPage(number: number): boolean {
    return Number.isSafeInteger(number) && number >= 1 && number <= (this.projection()?.page.count ?? 0);
  }

  async goToPage(number: number): Promise<void> {
    if (!this.canJump() || !this.validPage(number) || number === this.projection()?.page.number) return;
    await this.navigate(number, this.view());
  }

  canStep(delta: -1 | 1): boolean {
    const page = this.projection()?.page;
    if (!page || this.unlocking() || this.paging() || this.operations() > 0) return false;
    const target = page.number + delta;
    return target >= 1 && target <= page.count;
  }

  async step(delta: -1 | 1): Promise<void> {
    const page = this.projection()?.page;
    if (!page || !this.canStep(delta)) return;
    await this.navigate(page.number + delta, this.view());
  }

  async select(view: OverviewView): Promise<void> {
    if (!this.projection()?.counts || this.view() === view || this.unlocking() || this.paging() || this.operations()) return;
    await this.navigate(1, view);
  }

  private async navigate(page: number, view: OverviewView): Promise<void> {
    this.notice.set("");
    const revision = ++this.revision;
    this.loadingPage.set(page);
    this.expanded.set(null);
    try {
      await this.read(page, revision, view);
    } finally {
      if (revision === this.revision) this.loadingPage.set(null);
    }
  }

  expand(id: string): void {
    if (this.paging()) return;
    this.expanded.update((current) => current === id ? null : id);
  }

  guidance(id: string, key?: string | null): string {
    const draft = this.drafts().get(id);
    return key && draft?.key === key ? draft.text : "";
  }

  editGuidance(id: string, key: string | null | undefined, text: string): void {
    if (!key || !this.projection()?.panes.some(p => p.session.id === id && p.control.canGuide && p.control.draftKey === key)) return;
    const drafts = new Map(this.drafts());
    if (text) drafts.set(id, { key, text });
    else drafts.delete(id);
    this.drafts.set(drafts);
  }

  async openManual(id: string): Promise<boolean> {
    const location = this.manual().find(item => item.sessionId === id);
    if (!location || this.unlocking() || this.paging() || this.operations()) return false;
    await this.navigate(location.page, "attention");
    if (!this.unlocked() || this.paging()) return false;
    const exact = this.projection()?.panes.find(p => p.session.id === id && p.control.mode === "manual");
    if (!exact) {
      this.controlNotice.set("The manual session moved or is no longer available. Check Needs attention again.");
      return false;
    }
    this.controlNotice.set("");
    this.expanded.set(id);
    return true;
  }

  async openReplacement(target: NonNullable<OverviewPane["replacement"]>): Promise<void> {
    if (!this.access.canRead("overview") || this.view() !== "history" || this.paging() || this.operations()) return;
    await this.navigate(target.page, "history");
    if (!this.projection() || this.view() !== "history") return;
    const pane = this.projection()?.panes.find(item => item.session.id === target.sessionId);
    if (pane && pane.worktree?.verification?.runId === target.runId && pane.worktree.verification.status === "complete") {
      this.expanded.set(target.sessionId);
    } else this.notice.set("The replacement changed. Refresh History and check its current verification.");
  }

  async changePreference(preference: NonNullable<OverviewPane["preference"]>): Promise<void> {
    if (!this.access.canRead("overview") || this.paging() || this.operations() ||
        !this.projection()?.panes.some(pane => pane.preference === preference)) return;
    const revision = ++this.revision;
    this.operations.update(count => count + 1);
    this.saving.set(true);
    this.notice.set("Updating Overview…");
    const uncertain = "The change could not be confirmed. Refresh Overview before trying again.";
    try {
      const result = await this.native.changeOverviewPreference({ ...preference, dismissed: !preference.dismissed });
      if (revision !== this.revision) return;
      if (result.status === "error" && result.error.code !== "conflict") {
        this.notice.set("");
        this.failure(result.error);
        return;
      }
      this.notice.set(result.status === "error" ? result.error.message : !result.data.changed ? uncertain :
        preference.dismissed ? "Restored to Needs attention." : "Moved to History. You can restore it there.");
      await this.read(this.projection()?.page.number ?? 1, revision);
    } catch {
      if (revision === this.revision) this.notice.set(uncertain);
    } finally {
      this.operations.update(count => count - 1);
      this.saving.set(false);
    }
  }

  async operate(request: SessionControlRequest) {
    if (!this.access.canRead("overview") || this.paging()
      || !this.projection()?.panes.some((pane) => pane.session.id === request.sessionId)) {
      return {
        status: "error" as const,
        error: { code: "conflict", message: "The worker is no longer on this page." } satisfies WorkflowError,
      };
    }
    this.operations.update((count) => count + 1);
    const revision = ++this.revision;
    try {
      const result = await this.native.controlSession(request);
      if (result.status === "ok" && revision === this.revision) {
        this.controlNotice.set(request.operation === "return"
          ? "Control returned. Check Active for running sessions or History for finished sessions." : "");
        if (request.operation !== "takeover") {
          const drafts = new Map(this.drafts());
          drafts.delete(request.sessionId);
          this.drafts.set(drafts);
        }
        this.projection.update((projection) => projection && ({
          ...projection,
          panes: projection.panes.map((pane) => pane.session.id === request.sessionId
            ? { ...pane, control: result.data } : pane),
        }));
      }
      return result;
    } finally {
      this.operations.update((count) => count - 1);
    }
  }

  private async read(page: number, revision: number, view = this.view()): Promise<void> {
    try {
      const result = await this.native.readOverview(page, view);
      if (revision !== this.revision || !this.access.canRead("overview")) return;
      if (result.status === "error") this.failure(result.error);
      else this.accept(result.data, view);
    } catch {
      if (revision === this.revision) this.failure(undefined);
    }
  }

  private accept(projection: OverviewProjection, view: OverviewView): void {
    if (this.projection()?.page.number !== projection.page.number) this.expanded.set(null);
    this.unlocked.set(true);
    this.access.recordOverviewAuthorization(true);
    this.view.set(view);
    const drafts = this.drafts();
    if (drafts.size) {
      const current = new Map(projection.manual?.map(item => [item.sessionId, item.draftKey]));
      this.drafts.set(new Map([...drafts].filter(([id, draft]) => current.get(id) === draft.key)));
    }
    this.projection.set(projection);
    if (!projection.panes.some((pane) => pane.session.id === this.expanded())) this.expanded.set(null);
    this.status.set(this.unavailable() || projection.panes.length ? "" : [
      projection.counts ? this.views.find(item => item.id === view)?.empty : "No native session assignments are registered.",
      projection.sources?.codex === "unconfigured" && "Codex workers are not configured.",
      projection.sources?.worktrees === "unconfigured" && "Prepared worktrees are not configured.",
    ].filter(Boolean).join(" "));
  }

  private failure(error: WorkflowError | undefined): void {
    const managedUnavailable = this.access.isManaged("overview") && (!error?.code || error.code === "unavailable");
    const accessLost = error?.code === "locked" || error?.code === "denied" || error?.code === "setup_required";
    if (accessLost) this.access.recordOverviewAuthorization(false);
    if (managedUnavailable || accessLost) {
      this.clearProjection();
      this.canUnlock.set(error?.code !== "setup_required");
    }
    this.status.set(error?.code ? error.message : "The native worker overview is unavailable. Reconnect to retry.");
  }

  private clearProjection(): void {
    this.drafts.set(new Map());
    this.controlNotice.set("");
    this.notice.set("");
    this.view.set("active");
    this.unlocked.set(false);
    this.projection.set(null);
    this.expanded.set(null);
    this.loadingPage.set(null);
  }
}
