import { afterNextRender, afterRenderEffect, Component, computed, DestroyRef, inject, Injector, linkedSignal } from "@angular/core";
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
  protected readonly sessionReferences = computed(() => {
    const groups = new Map<string, string[]>();
    for (const pane of this.overview.projection()?.panes ?? []) {
      const name = (pane.sessionName ?? pane.task.title).trim().replace(/\s+/g, " ").toLowerCase();
      const group = groups.get(name) ?? [];
      group.push(pane.session.id);
      groups.set(name, group);
    }
    const references = new Map<string, string>();
    for (const ids of groups.values()) {
      if (ids.length < 2) continue;
      // Use the same suffix length for the group so a refresh cannot swap labels by position.
      const limit = Math.max(...ids.map(id => id.length));
      let length = 6;
      while (length < limit && new Set(ids.map(id => id.slice(-length))).size < ids.length) length += 2;
      for (const id of ids) references.set(id, "Session ending in " + id.slice(-length));
    }
    return references;
  });
  private readonly jumpScope = computed(() => this.overview.showJump()
    ? this.overview.view() + "/" + this.overview.projection()?.page.number : null);
  protected readonly pageNumber = linkedSignal({ source: this.jumpScope, computation: () => "" });
  protected readonly invalidPage = linkedSignal({ source: this.jumpScope, computation: () => false });

  protected jump(event: SubmitEvent): void {
    event.preventDefault();
    if (!this.overview.canJump()) return;
    const value = this.pageNumber().trim();
    const target = Number(value);
    if (!/^[0-9]+$/.test(value) || !this.overview.validPage(target)) {
      this.invalidPage.set(true);
      return;
    }
    this.invalidPage.set(false);
    this.pageNumber.set("");
    void this.overview.goToPage(target);
  }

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
