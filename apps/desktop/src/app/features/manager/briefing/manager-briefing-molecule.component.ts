import { Component, effect, inject, input, signal } from "@angular/core";
import { DesktopBridge } from "../../../native/desktop-bridge.service";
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
  readonly workspaceId = input.required<string>();
  protected readonly view = signal<Briefing | null>(null);
  protected readonly receipt = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly notice = signal("");
  private epoch = 0;
  private readSequence = 0;
  private refresh: () => void = () => {};

  constructor() {
    effect((onCleanup) => {
      const workspace = this.workspaceId();
      const epoch = ++this.epoch;
      this.view.set(null);
      this.receipt.set(null);
      this.notice.set("");
      this.busy.set(false);
      let expiry: ReturnType<typeof setTimeout>;
      const read = async () => {
        if (document.hidden || this.busy()) return;
        const id = ++this.readSequence;
        const result = await this.native.readManagerBriefing().catch(() => undefined);
        if (epoch !== this.epoch || id !== this.readSequence || this.busy()) return;
        const view = result?.status === "ok" ? result.data : undefined;
        clearTimeout(expiry);
        if (view?.availability !== "briefing" || view.handover.workspaceId !== workspace) {
          this.view.set(null);
          return;
        }
        const remaining = Date.parse(view.proposal?.expiresAt ?? "") - Date.now();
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

  protected async confirm() {
    const view = this.view();
    const proposal = view?.proposal;
    if (!view || view.handover.workspaceId !== this.workspaceId() || !proposal?.generation ||
        this.busy() || this.receipt() === proposal.proposalId) return;
    if (Date.parse(proposal.expiresAt) <= Date.now()) {
      this.view.set({ ...view, proposal: null });
      return;
    }
    const epoch = this.epoch;
    ++this.readSequence;
    this.busy.set(true);
    this.notice.set("");
    const { proposalId, previewId, generation } = proposal;
    const result = await this.native.confirmManagerBriefing({ decision: "yes", proposalId, previewId, generation })
      .catch(() => undefined);
    if (epoch !== this.epoch) return;
    this.busy.set(false);
    if (result?.status === "ok") {
      this.receipt.set(proposalId);
      this.notice.set("Review queued in Activity.");
    } else {
      this.notice.set("Check Activity and the current proposal before trying again.");
      this.refresh();
    }
  }
}
