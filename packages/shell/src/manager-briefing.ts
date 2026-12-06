import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { workspaceIdSchema } from "@praxis/contracts";
import type { WorkspaceId, WorkspaceStatus } from "@praxis/contracts";
import { z } from "zod";
import type { DailyDispatchDraft, previewDailyDispatch } from "./daily-plan-dispatch.js";
import { readGitMetadata } from "./git-layout.js";
import type { BriefingActivityScope, ManagerConversation, ManagerResetScope } from "./manager-conversation.js";
import type { CommitDailyPlanReview } from "./manager-delegation.js";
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
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const briefingConfirmation = z.strictObject({
  decision: z.literal("yes"), proposalId: digest, previewId: digest, generation: digest,
});
type Confirmation = z.infer<typeof briefingConfirmation>;
type Policy = z.infer<typeof policySchema>;
type Preview = NonNullable<ReturnType<typeof previewDailyDispatch>>;
type Scope = BriefingActivityScope & {
  repositoryCount: number;
  initialization: WorkspaceStatus;
  managerGrant?: string | null;
  verify(): void;
};
export type ManagerBriefingDependencies = {
  scope(): Promise<Scope | undefined>;
  preview(): Promise<Preview | undefined>;
  review?: {
    managerGrant(): string | null | undefined;
    existing(workspaceId: WorkspaceId, submissionId: string, previewId: string): Promise<{ requestId: string } | undefined>;
    request(draft: DailyDispatchDraft, submissionId: string, verify: () => void, commit: CommitDailyPlanReview):
      Promise<{ requestId: string }>;
  };
};

function policyIdentity(path: string) {
  const info = lstatSync(path, { bigint: true });
  if (!info.isFile() || info.size > 8_192n) throw new Error("The Manager briefing policy is unavailable.");
  return [info.dev, info.ino, info.birthtimeNs, info.ctimeNs, info.mtimeNs, info.size].join("/");
}

function submissionId(profile: string, binding: string, input: Confirmation) {
  const hash = createHash("sha256").update(JSON.stringify([profile, binding, input.generation, input.proposalId, input.previewId])).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

const changed = () => new Error("Review the current Manager briefing before confirming its proposal.");

function dayKey(instant: number, zone: string) {
  const format = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" });
  return format.formatToParts(instant).filter(({ type }) => type !== "literal").map(({ value }) => value).join("-");
}

export function projectManagerBriefing(policy: Policy, profile: string, scope: Scope, lastActivity: number | undefined,
  now: number, preview?: Preview, generation?: string) {
  if (lastActivity === undefined || lastActivity > now) return { availability: "current" as const };
  const day = dayKey(now, policy.zone);
  const localDayChanged = policy.afterDayChange && dayKey(lastActivity, policy.zone) !== day;
  const idle = policy.inactivityMinutes !== undefined && now - lastActivity >= policy.inactivityMinutes * 60_000;
  const reason = localDayChanged ? "new_day" : idle ? "inactivity" : null;
  if (!reason) return { availability: "current" as const };

  const expiresAt = preview?.window.closesAt;
  const ready = scope.managerGrant !== null && preview?.enabled && preview.window.workspaceId === scope.workspaceId &&
    Date.parse(preview.window.opensAt) <= now && expiresAt && now < Date.parse(expiresAt);
  const planned = ready ? preview.opportunities.find((option) => option.workspaceId === scope.workspaceId) : undefined;
  const proposal = planned && expiresAt ? {
    proposalId: createHash("sha256").update(JSON.stringify([
      scope.workspaceId, scope.anchor, profile, generation, day, reason, lastActivity, planned.planned.previewId, expiresAt,
      ...(scope.managerGrant ? [scope.managerGrant] : []),
    ])).digest("hex"),
    ticketId: planned.planned.hold.ticketId,
    previewId: planned.planned.previewId,
    title: planned.objective.slice(0, 120),
    expiresAt,
    ...(generation && { generation }),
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
    let identity: string;
    try { identity = policyIdentity(policyFile); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const raw = await readGitMetadata(policyFile, 8_192);
    if (!raw) return;
    const policy = policySchema.parse(JSON.parse(raw));
    const scope = await this.dependencies.scope();
    if (!scope || scope.workspaceId !== policy.workspaceId) return;
    const managerGrant = this.dependencies.review?.managerGrant();
    const verify = () => {
      scope.verify();
      if (policyIdentity(policyFile) !== identity || readManagerInitSettings(this.settingsFile).manager.profile !== profile ||
          this.dependencies.review?.managerGrant() !== managerGrant) throw changed();
    };
    verify();
    return { policy, scope: { ...scope, managerGrant, verify } };
  }

  async read(profile: string, conversation: ManagerConversation, loadReset?: () => Promise<ManagerResetScope>) {
    const context = await this.capture(profile);
    if (!context) return { availability: "unconfigured" };
    const reset = await loadReset?.();
    const sessionId = conversation.current().id;
    const generation = reset && conversation.resetGeneration(reset.binding, sessionId);
    const { view } = await this.observe(profile, conversation, context, generation);
    reset?.verify();
    if (conversation.current().id !== sessionId || reset && reset.handover?.workspaceId !== context.scope.workspaceId) throw changed();
    return view;
  }

  async confirm(profile: string, conversation: ManagerConversation, reset: ManagerResetScope, input: Confirmation) {
    const review = this.dependencies.review;
    const context = await this.capture(profile);
    if (!review || !context || reset.handover?.workspaceId !== context.scope.workspaceId) throw changed();
    const { scope } = context;
    const verifyScope = () => { reset.verify(); scope.verify(); };
    const verifyCurrent = () => {
      verifyScope();
      if (conversation.resetGeneration(reset.binding, conversation.current().id) !== input.generation) throw changed();
    };
    verifyCurrent();
    const id = submissionId(profile, reset.binding, input);
    const previous = await review.existing(scope.workspaceId, id, input.previewId);
    verifyCurrent();
    if (previous) return previous;
    const { view, draft, lastActivity } = await this.observe(profile, conversation, context, input.generation);
    const proposal = view.availability === "briefing" && view.proposal;
    if (!proposal || !draft || lastActivity === undefined ||
        proposal.proposalId !== input.proposalId || proposal.previewId !== input.previewId) throw changed();
    const expected = { binding: reset.binding, generation: input.generation, activity: scope, lastActivity };
    const expiresAt = Date.parse(proposal.expiresAt);
    let verifyGeneration = () => conversation.verifyBriefingGeneration(expected);
    const verify = () => {
      verifyScope();
      verifyGeneration();
      const now = Date.now();
      if (now >= expiresAt || dayKey(now, context.policy.zone) !== view.day) throw changed();
    };
    const commit: CommitDailyPlanReview = (write) => conversation.withBriefingGeneration(expected, (locked) => {
      const unlocked = verifyGeneration;
      verifyGeneration = locked;
      try { verify(); return write(); }
      finally { verifyGeneration = unlocked; }
    });
    verify();
    const receipt = await review.request(draft, id, verify, commit);
    return { requestId: receipt.requestId };
  }

  private async observe(profile: string, conversation: ManagerConversation,
    { policy, scope }: { policy: Policy; scope: Scope }, generation?: string) {
    const lastActivity = conversation.briefingActivity(scope);
    const now = Date.now();
    const preliminary = projectManagerBriefing(policy, profile, scope, lastActivity, now);
    if (preliminary.availability === "current") return { view: preliminary, lastActivity };
    const preview = await this.dependencies.preview();
    scope.verify();
    // Read the latest observation again after the asynchronous plan preview.
    const currentActivity = conversation.briefingActivity(scope);
    const view = projectManagerBriefing(policy, profile, scope, currentActivity, Date.now(), preview, generation);
    const proposal = view.availability === "briefing" && view.proposal;
    const draft = proposal ? preview?.opportunities.find((option) => option.workspaceId === scope.workspaceId &&
      option.planned.previewId === proposal.previewId) : undefined;
    return { view, draft, lastActivity: currentActivity };
  }
}
