import type { SetupEffort, SetupModelChoice } from "../../../native/desktop-bridge.service";

export const setupRoles = ["Manager", "Worker"] as const;
export type SetupRole = typeof setupRoles[number];

export const effortLabels: Record<SetupEffort, string> = {
  none: "Off", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max", ultra: "Ultra",
};

export function preferredModel(models: SetupModelChoice[], prior: string, preferred: string): string {
  if (models.some(({ id }) => id === prior)) return prior;
  const family = /(?:^|-)(sol|terra|opus|sonnet)(?:-|$)/.exec(preferred)?.[1];
  return (models.find(({ id }) => id === preferred) ??
    models.find(({ id }) => id.startsWith(preferred + "-")) ??
    (family ? models.find(({ id }) => id.split("-").includes(family)) : undefined) ?? models[0])?.id ?? "";
}

export function preferredEffort(efforts: SetupEffort[], prior: SetupEffort | null, preferred: SetupEffort | null): SetupEffort | null {
  if (prior && efforts.includes(prior)) return prior;
  if (preferred && efforts.includes(preferred)) return preferred;
  return efforts.includes("medium") ? "medium" : efforts[0] ?? null;
}
