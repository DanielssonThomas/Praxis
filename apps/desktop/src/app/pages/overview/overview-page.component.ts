import { Component, DestroyRef, inject } from "@angular/core";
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
    this.overview.visit(true);
    const timer = setInterval(() => { void this.overview.refresh(); }, 1_000);
    inject(DestroyRef).onDestroy(() => {
      this.overview.visit(false);
      clearInterval(timer);
    });
  }
}
