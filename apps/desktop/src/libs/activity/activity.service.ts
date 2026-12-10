import { computed, DestroyRef, effect, Injectable, inject, signal, untracked } from "@angular/core";
import { DesktopBridge } from "../../app/native/desktop-bridge.service";
import { ActivityNavigation } from "../../app/native/activity-navigation.service";
import type { ActivityCard, DecideActivityRequest, OperationFeed, OperatorDecision, WorkflowError } from "../../app/native/desktop-bridge.service";
import { WorkspaceOperatorService } from "../../app/native/workspace-operator.service";
import { approvalIsOpen, isActivityReview, matchesActivityReview } from "./activity-review";
import type { ActivityReview } from "./models/activity-review.model";

@Injectable({ providedIn: "root" })
export class ActivityService {
  private readonly bridge = inject(DesktopBridge);
  private readonly navigation = inject(ActivityNavigation);
  private readonly access = inject(WorkspaceOperatorService);
  private readonly feedCurrent = signal(false);
  private revision = 0;
  private operationsRevision = 0;
  private refreshing = false;

  readonly supported = this.bridge.available;
  readonly opened = signal(false);
  readonly unlocked = signal(false);
  readonly busy = signal(false);
  readonly cards = this.navigation.cards;
  readonly operations = signal<OperationFeed | null>(null);
  readonly historyUnavailable = signal(false);
  readonly historyBusy = signal(false);
  readonly selectedOperation = signal<string | undefined>(undefined);
  readonly selectedRequest = signal<string | undefined>(undefined);
  readonly visibleCards = computed(() => {
    const request = this.selectedRequest();
    return request ? this.cards().filter(({ requestId }) => requestId === request) : this.cards();
  });
  readonly status = signal("");
  readonly now = signal(Date.now());
  readonly attentionCount = computed(() => {
    if (!this.unlocked() || !this.feedCurrent()) return 0;
    const now = this.now();
    return this.cards().filter((card) => isActivityReview(card) && approvalIsOpen(card, now)).length;
  });

  constructor() {
    if (!this.supported) return;
    effect(() => {
      this.bridge.workspaceRevision();
      untracked(() => {
        ++this.revision;
        this.feedCurrent.set(false);
        this.cards.set([]);
        this.selectedRequest.set(undefined);
        this.selectOperation();
        void this.refresh();
      });
    });
    effect(() => {
      const target = this.navigation.pending();
      if (!target) return;
      untracked(() => target.kind === "operation" ? this.openOperation(target.id) : this.openRequest(target.id));
    });
    this.access.connect("activity", {
      read: () => this.refresh(),
      unlock: () => this.unlocked() ? this.refresh() : this.unlock(""),
      disconnect: () => {
        ++this.revision;
        this.clearFeed();
        this.status.set("Activity is unavailable.");
      },
    }, this.opened);
    const timer = setInterval(() => {
      this.now.set(Date.now());
      void this.refresh();
    }, 1_500);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
  }

  toggle(): void {
    if (this.opened()) this.close();
    else this.opened.set(true);
  }

  close(): void {
    this.opened.set(false);
    this.selectedRequest.set(undefined);
    this.selectOperation();
  }

  openOperation(operationId: string): void {
    this.selectedRequest.set(undefined);
    this.opened.set(true);
    this.selectOperation(operationId);
  }

  openRequest(requestId: string): void {
    this.selectedRequest.set(requestId);
    this.opened.set(true);
    this.selectOperation();
  }

  selectOperation(operationId?: string): void {
    this.selectedOperation.set(operationId);
    this.historyUnavailable.set(false);
    this.operations.set(null);
    void this.refreshOperations();
  }

  async unlock(token: string): Promise<void> {
    if (this.busy()) return;
    this.access.beginUnlock("activity", token);
    this.busy.set(true);
    ++this.revision;
    try {
      const result = await this.bridge.unlockActivity(token);
      if (result.status === "error") {
        this.status.set(this.message(result.error));
        return;
      }
      if (!this.access.acceptUnlock("activity", token)) return;
      this.unlocked.set(true);
      this.acceptFeed(result.data);
      this.status.set(result.data.length ? "" : "No activity.");
      void this.refreshOperations();
    } catch {
      this.status.set("Activity could not be opened.");
    } finally {
      this.busy.set(false);
    }
  }

  async lock(): Promise<void> {
    if (this.busy()) return;
    this.access.lock("activity");
    this.busy.set(true);
    ++this.revision;
    this.clearFeed();
    this.status.set("");
    try {
      await this.bridge.lockActivity();
    } catch {
      this.status.set("Activity could not be locked.");
    } finally {
      this.busy.set(false);
    }
  }

  private async refresh(preserveFeedback = false): Promise<void> {
    if (!this.unlocked() || !this.access.canRead("activity") || this.busy() || this.refreshing) return;
    const revision = this.revision;
    this.refreshing = true;
    try {
      const result = await this.bridge.readActivity();
      if (revision !== this.revision || !this.access.canRead("activity")) return;
      if (result.status === "ok") {
        const recovering = !this.feedCurrent();
        this.acceptFeed(result.data);
        if ((recovering && !preserveFeedback) || this.status() === "No activity.") {
          this.status.set(result.data.length ? "" : "No activity.");
        }
        void this.refreshOperations();
      } else {
        this.feedCurrent.set(false);
        if (this.access.isManaged("activity")) this.clearFeed();
        this.report(result.error);
      }
    } catch {
      if (revision === this.revision) {
        this.feedCurrent.set(false);
        if (this.access.isManaged("activity")) this.clearFeed();
        this.status.set("Activity is unavailable.");
      }
    } finally {
      this.refreshing = false;
    }
  }

  private async refreshOperations(): Promise<void> {
    if (!this.unlocked() || !this.opened() || !this.access.canRead("activity")) return;
    const revision = this.revision;
    const workspace = this.bridge.workspaceRevision();
    const read = ++this.operationsRevision;
    const selected = this.selectedOperation();
    if (!this.operations()) this.historyBusy.set(true);
    const result = await this.bridge.readActivityOperations(selected).catch(() => undefined);
    if (read === this.operationsRevision) this.historyBusy.set(false);
    if (revision !== this.revision || selected !== this.selectedOperation()
      || read !== this.operationsRevision || workspace !== this.bridge.workspaceRevision()
      || !this.opened() || !this.access.canRead("activity")) return;
    this.historyUnavailable.set(result?.status !== "ok");
    this.operations.set(result?.status === "ok" ? result.data : null);
  }

  inspect(requestId: string): Promise<void> {
    return this.update(() => this.bridge.inspectActivity({ requestId }));
  }

  canDecide(review: ActivityReview, now = this.now()): boolean {
    return this.unlocked() && this.access.canRead("activity") && this.feedCurrent() && !this.busy()
      && approvalIsOpen(review, now)
      && matchesActivityReview(this.cards().find(({ requestId }) => requestId === review.requestId), review);
  }

  async decide(review: ActivityReview, decision: OperatorDecision): Promise<void> {
    if (!this.canDecide(review, Date.now())) return;
    const request: DecideActivityRequest = {
      requestId: review.requestId, approvalId: review.phase.approval.id, decision,
    };
    await this.update(() => this.bridge.decideActivity(request));
  }

  private async update(request: () => ReturnType<DesktopBridge["inspectActivity"]>): Promise<void> {
    if (this.busy() || !this.unlocked() || !this.access.canRead("activity")) return;
    this.busy.set(true);
    const revision = ++this.revision;
    try {
      const result = await request();
      if (revision !== this.revision || !this.access.canRead("activity")) return;
      if (result.status === "error") {
        const code = result.error?.code;
        if (code === "conflict" || code === "invalid_input") {
          this.feedCurrent.set(false);
        }
        this.report(result.error);
      } else {
        this.cards.update((cards) => cards.map((card) => card.requestId === result.data.requestId ? result.data : card));
        this.status.set("");
      }
    } catch {
      this.status.set("The activity request failed.");
    } finally {
      this.busy.set(false);
      void this.refresh(true);
    }
  }

  private acceptFeed(cards: readonly ActivityCard[]): void {
    this.now.set(Date.now());
    this.cards.set(cards);
    this.feedCurrent.set(true);
  }

  private clearFeed(): void {
    this.unlocked.set(false);
    this.historyUnavailable.set(false);
    this.cards.set([]);
    this.operations.set(null);
    this.historyBusy.set(false);
    this.selectedOperation.set(undefined);
    this.selectedRequest.set(undefined);
    this.feedCurrent.set(false);
  }

  private report(error: WorkflowError | undefined): void {
    if (error?.code === "locked" || error?.code === "denied") this.clearFeed();
    this.status.set(this.message(error));
  }

  private message(error: WorkflowError | undefined): string {
    return error?.code ? error.message : "Activity is unavailable.";
  }
}
