import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { workspaceIdSchema } from "@praxis/contracts";
import type { WorkspaceStatus } from "@praxis/contracts";
import { z } from "zod";
import type { previewDailyDispatch } from "./daily-plan-dispatch.js";
import { readGitMetadata } from "./git-layout.js";
import type { BriefingActivityScope, ManagerConversation } from "./manager-conversation.js";
import { readManagerInitSettings } from "./manager-onboarding.js";

const policySchema = z.strictObject({
  version: z.literal(1),
  workspaceId: workspaceIdSchema,
  zone: z.string().min(1).max(64).refine((value) => {
    try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; }
    catch { return false; }
  }),
  afterDayChange: z.boolean().default(true),
  inactivityMinutes: z.int().min(1).max(10_080).optional(),
}).refine(({ afterDayChange, inactivityMinutes }) => afterDayChange || inactivityMinutes !== undefined);
type Policy = z.infer<typeof policySchema>;
type Preview = NonNullable<ReturnType<typeof previewDailyDispatch>>;
type Scope = BriefingActivityScope & {
  repositoryCount: number;
  initialization: WorkspaceStatus;
  verify(): void | Promise<void>;
};
export type ManagerBriefingDependencies = {
  scope(): Promise<Scope | undefined>;
  preview(): Promise<Preview | undefined>;
};

function dayKey(instant: number, zone: string) {
  const format = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" });
  return format.formatToParts(instant).filter(({ type }) => type !== "literal").map(({ value }) => value).join("-");
}

export function projectManagerBriefing(policy: Policy, profile: string, scope: Scope, lastActivity: number | undefined,
  now: number, preview?: Preview) {
  if (lastActivity === undefined || lastActivity > now) return { availability: "current" as const };
  const day = dayKey(now, policy.zone);
  const localDayChanged = policy.afterDayChange && dayKey(lastActivity, policy.zone) !== day;
  const idle = policy.inactivityMinutes !== undefined && now - lastActivity >= policy.inactivityMinutes * 60_000;
  const reason = localDayChanged ? "new_day" : idle ? "inactivity" : null;
  if (!reason) return { availability: "current" as const };

  const expiresAt = preview?.window.closesAt;
  const ready = preview?.enabled && preview.window.workspaceId === scope.workspaceId &&
    Date.parse(preview.window.opensAt) <= now && expiresAt && now < Date.parse(expiresAt);
  const planned = ready ? preview.opportunities.find((option) => option.workspaceId === scope.workspaceId) : undefined;
  const proposal = planned && expiresAt ? {
    proposalId: createHash("sha256").update(JSON.stringify([
      scope.workspaceId, scope.anchor, profile, day, reason, lastActivity, planned.planned.previewId, expiresAt,
    ])).digest("hex"),
    ticketId: planned.planned.hold.ticketId,
    previewId: planned.planned.previewId,
    title: planned.objective.slice(0, 120),
    expiresAt,
  } : null;
  return {
    availability: "briefing" as const, reason, day, zone: policy.zone,
    handover: { workspaceId: scope.workspaceId, repositoryCount: Math.min(1_000, scope.repositoryCount),
      initialization: scope.initialization },
    proposal,
  };
}

export class ManagerBriefing {
  constructor(private readonly settingsFile: string, private readonly dependencies: ManagerBriefingDependencies) {}

  async capture(profile: string) {
    const policyFile = join(dirname(this.settingsFile), "manager-briefing.json");
    const raw = await readGitMetadata(policyFile, 8_192);
    if (!raw) return;
    const policy = policySchema.parse(JSON.parse(raw));
    const scope = await this.dependencies.scope();
    if (!scope || scope.workspaceId !== policy.workspaceId) return;
    const verify = async () => {
      const currentPolicy = await readGitMetadata(policyFile, 8_192);
      await scope.verify();
      if (currentPolicy !== raw || readManagerInitSettings(this.settingsFile).manager.profile !== profile) {
        throw new Error("The Manager briefing scope changed.");
      }
    };
    await verify();
    return { policy, scope: { ...scope, verify } };
  }

  async read(profile: string, conversation: ManagerConversation) {
    const context = await this.capture(profile);
    if (!context) return { availability: "unconfigured" };
    const { policy, scope } = context;
    const lastActivity = conversation.briefingActivity(scope);
    const now = Date.now();
    const preliminary = projectManagerBriefing(policy, profile, scope, lastActivity, now);
    if (preliminary.availability === "current") return preliminary;
    const preview = await this.dependencies.preview();
    await scope.verify();
    // Read the latest observation again after the asynchronous plan preview.
    return projectManagerBriefing(policy, profile, scope, conversation.briefingActivity(scope), Date.now(), preview);
  }
}
