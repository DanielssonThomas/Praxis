import { afterNextRender, afterRenderEffect, Component, DestroyRef, inject, Injector } from "@angular/core";
import { DOCUMENT } from "@angular/common";
import { ButtonAtom } from "../../../libs/ui/button";
import { OperatorUnlockMolecule } from "../../../libs/ui/operator-unlock";
import { OverviewService, OverviewWorkerOrganism } from "../../../libs/overview";
import { RouterLink } from '@angular/router';

@Component({
  selector: "praxis-overview",
  imports: [ButtonAtom, RouterLink, OperatorUnlockMolecule, OverviewWorkerOrganism],
  templateUrl: "./overview-page.component.html",
  styleUrl: "./overview-page.component.css",
})
export class OverviewPage {
  protected readonly overview = inject(OverviewService);

  private readonly document = inject(DOCUMENT);
  private readonly injector = inject(Injector);

  protected async openManual(id: string): Promise<void> {
    if (!await this.overview.openManual(id)) return;
    afterNextRender(() => {
      if (this.overview.expanded() !== id) return;
      const details = this.document.getElementById("details-" + id);
      details?.querySelector<HTMLElement>("textarea, [data-operation=return]")?.focus();
    }, { injector: this.injector });
  }

  constructor() {
    const document = this.document;
    this.overview.visit(true);
    let focusedSession: string | undefined;
    const trackSession = (event: FocusEvent) => {
      const field = event.target instanceof Element ? event.target.closest<HTMLElement>("article[data-session-id]") : null;
      focusedSession = field?.dataset["sessionId"];
    };
    document.addEventListener("focusin", trackSession);
    afterRenderEffect(() => {
      const moved = this.overview.manual();
      // Only replace focus lost with the removed pane. Never take it away from
      // Activity, navigation or an unrelated worker while a refresh is pending.
      if (focusedSession && document.activeElement === document.body &&
          moved.some(item => item.sessionId === focusedSession)) {
        document.getElementById("open-manual-" + focusedSession)?.focus();
      }
    });
    const refresh = () => {
      if (document.visibilityState === "visible") void this.overview.refresh();
    };
    const timer = setInterval(refresh, 1_000);
    document.addEventListener("visibilitychange", refresh);
    inject(DestroyRef).onDestroy(() => {
      document.removeEventListener("focusin", trackSession);
      this.overview.visit(false);
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    });
  }
}
