import { inject } from "@angular/core";
import type { CanDeactivateFn, CanMatchFn, Routes } from "@angular/router";
import { ManagerTemplate } from "../features/manager";
import { OverviewTemplate } from "../features/overview";
import { DailyPlanPageTemplate } from "./daily-plan-page/daily-plan-page-template.component";
import { KanbanTemplate } from "../features/kanban";
import { ReportsTemplate } from "../features/reports";
import { SetupActivity, SetupGuideOrganism } from "../features/setup";
import { SystemHealthTemplate } from "../features/system-health";
import { SettingsTemplate } from "../features/settings";
import { managerView, views } from "./shell-navigation";
import { WorkspaceAccessService } from "./workspace-access.service";

const pages = {
  manager: ManagerTemplate,
  overview: OverviewTemplate,
  today: DailyPlanPageTemplate,
  kanban: KanbanTemplate,
  reports: ReportsTemplate,
  setup: SetupGuideOrganism,
  settings: SettingsTemplate,
};

const workspaceAvailable: CanMatchFn = (_route, segments) => {
  const access = inject(WorkspaceAccessService);
  if (segments[0]?.path === "setup" && access.starting()) return true;
  return access.canOpen();
};
const setupIdle: CanDeactivateFn<SetupGuideOrganism> = () => !inject(SetupActivity).busy();

export const routes: Routes = [
  { path: "health", component: SystemHealthTemplate, title: "System health — Praxis" },
  {
    path: "",
    canMatch: [workspaceAvailable],
    children: [
      ...views.flatMap(({ id, label }) => id === "health" ? [] : [{
        path: id, component: pages[id], title: `${label} — Praxis`, ...(id === "setup" ? { canDeactivate: [setupIdle] } : {}),
      }]),
      { path: "", pathMatch: "full", redirectTo: managerView.id },
      { path: "**", redirectTo: managerView.id },
    ],
  },
  { path: "**", component: SetupGuideOrganism, title: "Setup — Praxis", canDeactivate: [setupIdle] },
];
