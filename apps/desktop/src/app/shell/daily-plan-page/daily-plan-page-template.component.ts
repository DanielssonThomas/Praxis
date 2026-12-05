import { Component, inject } from "@angular/core";
import { ActivatedRoute } from "@angular/router";
import { ActivityService } from "../../features/activity";
import { DailyPlanOrganism } from "../../features/daily-plan";

@Component({
  selector: "praxis-daily-plan-page",
  imports: [DailyPlanOrganism],
  templateUrl: "./daily-plan-page-template.component.html",
  styleUrl: "./daily-plan-page-template.component.css",
})
export class DailyPlanPageTemplate {
  protected readonly activity = inject(ActivityService);
  protected readonly origin = inject(ActivatedRoute).snapshot.queryParamMap.get("from") === "manager"
    ? "manager" : "overview";
}
