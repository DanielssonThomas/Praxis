import { Component, inject } from "@angular/core";
import { ActivatedRoute } from "@angular/router";
import { ActivityService } from "../../../libs/activity";
import { DailyPlanOrganism } from "../../../libs/daily-plan";

@Component({
  selector: "praxis-daily-plan-page",
  imports: [DailyPlanOrganism],
  templateUrl: "./daily-plan-page.component.html",
  styleUrl: "./daily-plan-page.component.css",
})
export class DailyPlanPage {
  protected readonly activity = inject(ActivityService);
  protected readonly origin = inject(ActivatedRoute).snapshot.queryParamMap.get("from") === "manager"
    ? "manager" : "overview";
}
