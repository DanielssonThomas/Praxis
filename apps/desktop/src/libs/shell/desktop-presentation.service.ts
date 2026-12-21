import { DOCUMENT } from "@angular/common";
import { DestroyRef, effect, inject, Injectable, signal, untracked } from "@angular/core";
import { ActivityService } from "../activity";
import { SetupActivity } from "../setup";
import { DesktopBridge, type PresentationOffer, type PresentationOperation } from "../../app/native/desktop-bridge.service";
import { WorkspaceOperatorService } from "../../app/native/workspace-operator.service";
import { views } from "./shell-navigation";
import { ShellNavigationService } from "./shell-navigation.service";
import { WorkspaceAccessService } from "./workspace-access.service";

const pollMs = 1_500;
const editors = "input, textarea, select, [contenteditable]:not([contenteditable=false])";

@Injectable({ providedIn: "root" })
export class DesktopPresentationService {
  private readonly access = inject(WorkspaceAccessService);
  private readonly operator = inject(WorkspaceOperatorService);
  private readonly setup = inject(SetupActivity);
  private readonly navigation = inject(ShellNavigationService);
  private readonly activity = inject(ActivityService);
  private readonly desktop = inject(DesktopBridge);
  private readonly document = inject(DOCUMENT);
  private readonly edited = new WeakSet<Element>();
  private readonly offer = signal<PresentationOffer | null>(null);
  private readonly displayed = signal<PresentationOffer | null>(null);
  private readonly feedback = signal("");
  private desktopId: string | undefined;
  private busy = false;
  private polling = false;
  readonly pending = this.offer.asReadonly();
  readonly recent = this.displayed.asReadonly();
  readonly message = this.feedback.asReadonly();

  constructor() {
    if (!this.desktop.available) return;
    const listeners = new AbortController();
    const markEditor = (event: Event) => {
      const target = event.target;
      if (target instanceof Element && target.matches(editors) && !target.closest("praxis-command-bar")) {
        this.edited.add(target.closest("form") ?? target);
      }
    };
    this.document.addEventListener("input", markEditor, { capture: true, signal: listeners.signal });
    this.document.addEventListener("change", markEditor, { capture: true, signal: listeners.signal });
    // Explicit editor cancellation or navigation removes its nodes from the check.
    this.document.addEventListener("reset", (event) => {
      if (event.target instanceof Element) this.edited.delete(event.target);
    }, { capture: true, signal: listeners.signal });
    inject(DestroyRef).onDestroy(() => listeners.abort());

    effect(onCleanup => {
      this.desktop.workspaceRevision();
      if (!this.access.open()) return;
      const desktopId = crypto.randomUUID();
      this.desktopId = desktopId;
      const poll = () => { void this.refresh(desktopId); };
      untracked(poll);
      const timer = setInterval(poll, pollMs);
      onCleanup(() => {
        clearInterval(timer);
        this.desktopId = undefined;
        this.offer.set(null);
        this.displayed.set(null);
        this.feedback.set("");
        void this.exchange({ kind: "leave", desktopId });
      });
    });
  }

  title({ target }: PresentationOffer) {
    if (target === "activity") return "Activity";
    if (target === "activity_review") return "Activity review";
    if (target === "worker_question") return "Worker question";
    return views.find(({ id }) => id === target)?.label ?? "Desktop request";
  }

  async open() {
    const request = this.offer(), desktopId = this.desktopId;
    if (this.blocked()) {
      this.feedback.set("Finish the current editor before opening this request.");
      return;
    }
    if (request && desktopId) await this.apply(desktopId, request, false);
  }

  async dismiss(request: PresentationOffer) {
    const desktopId = this.desktopId;
    if (!desktopId || !this.access.open()) return;
    const result = await this.exchange({ kind: "acknowledge", desktopId, submissionId: request.submissionId, status: "dismissed" });
    if (this.desktopId !== desktopId) return;
    if (!result?.accepted) {
      if (this.offer()?.submissionId === request.submissionId || this.displayed()?.submissionId === request.submissionId) {
        this.feedback.set("Praxis could not dismiss the request. Try Dismiss again.");
      }
      return;
    }
    this.feedback.set("");
    if (this.offer()?.submissionId === request.submissionId) this.offer.set(null);
    if (this.displayed()?.submissionId === request.submissionId) this.displayed.set(null);
    if (result?.accepted && request.target === "activity_review" && this.activity.selectedRequest() === request.reviewId) {
      this.activity.close();
    }
  }

  async checkExchange() {
    // Poll only. Opening, acknowledging or replacing an offer still belongs to the desktop.
    return this.desktop.review.run("exchange_desktop_presentation", async () => {
      const id = this.desktopId;
      if (!id || !this.eligible(id)) return "failed";
      const result = await this.exchange({ kind: "poll", desktopId: id });
      if (!this.eligible(id)) return "interrupted";
      return result?.accepted ? "checked" : "failed";
    }, value => value);
  }

  private async refresh(desktopId: string) {
    if (this.polling || this.busy || !this.eligible(desktopId)) return;
    this.polling = true;
    try {
      const result = await this.exchange({ kind: "poll", desktopId });
      if (!this.eligible(desktopId)) return;
      const offered = result?.offer;
      const selected = offered && await this.operator.readSelectedWorkspace();
      if (!this.eligible(desktopId)) return;
      const request = offered && selected?.id === offered.workspaceId ? offered : null;
      if (request?.submissionId !== this.offer()?.submissionId) this.feedback.set("");
      this.offer.set(request);
      const displayed = this.displayed();
      if (!result?.accepted || (request && displayed?.submissionId !== request.submissionId) ||
          (displayed?.target === "worker_question" && result.displayedQuestion !== displayed.submissionId)) this.displayed.set(null);
      if (request && result?.automatic) await this.apply(desktopId, request, true);
    } finally {
      this.polling = false;
    }
  }

  private async apply(desktopId: string, request: PresentationOffer, automatic: boolean) {
    if (this.busy || !this.eligible(desktopId) || this.blocked()) return;
    this.busy = true;
    try {
      const selected = await this.operator.readSelectedWorkspace();
      if (!this.eligible(desktopId) || selected?.id !== request.workspaceId) return;
      const state = await this.exchange({ kind: "poll", desktopId });
      if (!this.eligible(desktopId) || this.blocked() || (automatic && !state?.automatic)
        || state?.offer?.submissionId !== request.submissionId || state.offer.workspaceId !== request.workspaceId
        || state.offer.target !== request.target || state.offer.reviewId !== request.reviewId
        || state.offer.questionId !== request.questionId) return;
      if (request.target === "activity") {
        this.activity.opened.set(true);
      } else if (request.target === "activity_review") {
        if (!request.reviewId) return;
        if (this.activity.selectedRequest() !== request.reviewId || !this.activity.opened()) this.activity.openRequest(request.reviewId);
        if (!this.activity.cards().some(({ requestId }) => requestId === request.reviewId)) return;
      } else if (request.target === "worker_question") {
        if (!state.offer.question || !request.questionId) return;
      } else {
        const view = views.find(({ id }) => id === request.target);
        if (!view) return;
        await this.navigation.navigate(view.id);
        if (this.navigation.view().id !== view.id) return;
      }
      if (!this.eligible(desktopId)) return;
      const result = await this.exchange({ kind: "acknowledge", desktopId, submissionId: request.submissionId, status: "displayed" });
      if (this.eligible(desktopId) && result?.accepted) {
        this.feedback.set("");
        this.displayed.set(state.offer);
        this.offer.set(null);
      }
    } finally {
      this.busy = false;
    }
  }

  private eligible(desktopId: string) {
    return this.desktopId === desktopId && this.access.open() && this.operator.canRead("workspaces");
  }

  private blocked(): boolean {
    const active = this.document.activeElement;
    return this.setup.busy() || this.document.querySelector('dialog[open], [aria-modal="true"]') !== null
      || (active?.matches(editors) === true && !active.closest("praxis-command-bar"))
      || Array.from(this.document.querySelectorAll(`form, ${editors}`)).some((element) => this.edited.has(element));
  }

  private async exchange(operation: PresentationOperation) {
    const result = await this.desktop.exchangeDesktopPresentation(operation).catch(() => undefined);
    return result?.status === "ok" ? result.data : undefined;
  }
}
