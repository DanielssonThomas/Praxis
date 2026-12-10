import { inject } from "@angular/core";
import type { CanDeactivateFn, CanMatchFn, Routes } from "@angular/router";
import { ManagerPage } from "../pages/manager/manager-page.component";
import { OverviewPage } from "../pages/overview/overview-page.component";
import { DailyPlanPage } from "../pages/today/daily-plan-page.component";
import { KanbanPage } from "../pages/kanban/kanban-page.component";
import { ReportsPage } from "../pages/reports/reports-page.component";
import { SetupActivity } from "../../libs/setup";
import { SetupPage } from "../pages/setup/setup-page.component";
import { SystemHealthPage } from "../pages/system-health/system-health-page.component";
import { SettingsPage } from "../pages/settings/settings-page.component";
import { managerView, views, WorkspaceAccessService } from "../../libs/shell";

const pages = {
  manager: ManagerPage,
  overview: OverviewPage,
  today: DailyPlanPage,
  kanban: KanbanPage,
  reports: ReportsPage,
  setup: SetupPage,
  settings: SettingsPage,
};

const workspaceAvailable: CanMatchFn = (_route, segments) => {
  const access = inject(WorkspaceAccessService);
  if (segments[0]?.path === "setup" && access.starting()) return true;
  return access.canOpen();
};
const setupIdle: CanDeactivateFn<SetupPage> = () => !inject(SetupActivity).busy();

export const routes: Routes = [
  { path: "health", component: SystemHealthPage, title: "System health — Praxis" },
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
  { path: "**", component: SetupPage, title: "Setup — Praxis", canDeactivate: [setupIdle] },
];
