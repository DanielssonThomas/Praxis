import { Component, DestroyRef, inject } from "@angular/core";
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

  constructor() {
    const document = inject(DOCUMENT);
    this.overview.visit(true);
    const refresh = () => {
      if (document.visibilityState === "visible") void this.overview.refresh();
    };
    const timer = setInterval(refresh, 1_000);
    document.addEventListener("visibilitychange", refresh);
    inject(DestroyRef).onDestroy(() => {
      this.overview.visit(false);
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    });
  }
}
