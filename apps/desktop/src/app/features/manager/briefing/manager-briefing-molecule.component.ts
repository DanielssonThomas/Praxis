import { Component, effect, inject, input, signal } from "@angular/core";
import { DesktopBridge } from "../../../native/desktop-bridge.service";
import { ActivityNavigation } from "../../../native/activity-navigation.service";
import { ButtonAtom } from "../../../ui/button/button-atom.component";
import type { Briefing } from "./manager-briefing.model";

@Component({
  selector: "praxis-manager-briefing",
  imports: [ButtonAtom],
  templateUrl: "./manager-briefing-molecule.component.html",
  styleUrl: "./manager-briefing-molecule.component.css",
})
export class ManagerBriefingMolecule {
  private readonly native = inject(DesktopBridge);
  protected readonly activity = inject(ActivityNavigation);
  readonly workspaceId = input.required<string>();
  protected readonly view = signal<Briefing | null>(null);
  protected readonly receipt = signal<{ proposalId: string; requestId: string } | null>(null);
  protected readonly busy = signal(false);
  protected readonly notice = signal("");
  private epoch = 0;
  private readSequence = 0;
  private dismissed?: string;
  protected readonly readFailed = signal(false);
  protected refresh: () => void = () => {};

  constructor() {
    effect((onCleanup) => {
      const workspace = this.workspaceId();
      const epoch = ++this.epoch;
      this.view.set(null);
      this.receipt.set(null);
      this.dismissed = undefined;
      this.readFailed.set(false);
      this.notice.set("");
      this.busy.set(false);
      let expiry: ReturnType<typeof setTimeout>;
      const read = async () => {
        if (document.hidden || this.busy()) return;
        const id = ++this.readSequence;
        const result = await this.native.readManagerBriefing().catch(() => undefined);
        if (epoch !== this.epoch || id !== this.readSequence || this.busy()) return;
        this.readFailed.set(result?.status !== "ok");
        const view = result?.status === "ok" ? result.data : undefined;
        clearTimeout(expiry);
        if (view?.availability !== "briefing" || view.handover.workspaceId !== workspace) {
          this.view.set(null);
          return;
        }
        const remaining = Date.parse(view.proposal?.expiresAt ?? "") - Date.now();
        if (view.proposal && view.proposal.proposalId === this.dismissed) {
          this.view.set(null);
          return;
        }
        this.view.set(remaining > 0 ? view : { ...view, proposal: null });
        if (remaining > 0) expiry = setTimeout(() => this.view.set({ ...view, proposal: null }), Math.min(remaining, 2147483647));
      };
      this.refresh = () => void read();
      queueMicrotask(this.refresh);
      const timer = setInterval(this.refresh, 60_000);
      document.addEventListener("visibilitychange", this.refresh);
      onCleanup(() => {
        ++this.epoch;
        clearTimeout(expiry);
        clearInterval(timer);
        document.removeEventListener("visibilitychange", this.refresh);
      });
    });
  }

  protected dismiss(proposalId: string) {
    if (this.busy() || this.view()?.proposal?.proposalId !== proposalId) return;
    this.dismissed = proposalId;
    this.view.set(null);
  }

  protected expiry(instant: string, zone: string): string {
    return new Intl.DateTimeFormat(undefined, { timeZone: zone, hour: "numeric", minute: "2-digit",
      timeZoneName: "short", month: "short", day: "numeric" }).format(new Date(instant));
  }

  protected async confirm(displayed: NonNullable<Briefing["proposal"]>) {
    const view = this.view();
    const current = view?.proposal;
    if (!view || !current || view.handover.workspaceId !== this.workspaceId() || !displayed.generation ||
        current.proposalId !== displayed.proposalId || current.previewId !== displayed.previewId ||
        current.generation !== displayed.generation || this.busy() ||
        this.receipt()?.proposalId === displayed.proposalId) return;
    if (!(Date.parse(displayed.expiresAt) > Date.now())) {
      this.view.set({ ...view, proposal: null });
      return;
    }
    const epoch = this.epoch;
    ++this.readSequence;
    this.busy.set(true);
    this.notice.set("");
    const { proposalId, previewId, generation } = displayed;
    const result = await this.native.confirmManagerBriefing({ decision: "yes", proposalId, previewId, generation })
      .catch(() => undefined);
    if (epoch !== this.epoch) return;
    this.busy.set(false);
    if (result?.status === "ok") {
      this.receipt.set({ proposalId, requestId: result.data.requestId });
      this.notice.set("Review queued in Activity.");
    } else {
      this.notice.set("Check Activity and the current proposal before trying again.");
      this.refresh();
    }
  }
}
