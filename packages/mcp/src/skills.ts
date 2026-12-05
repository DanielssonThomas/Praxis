import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { eventIdSchema, sessionIdSchema, taskIdSchema } from "@praxis/contracts";
import { z } from "zod";

export const skillIdSchema = z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const findingKeySchema = z.string().max(80)
  .transform((value) => value.trim().toLowerCase().replace(/[\s_]+/g, "-")).pipe(skillIdSchema);
const summary = z.string().trim().min(1).max(512);
const note = z.string().trim().min(1).max(2_048);
const revision = z.int().positive();

export const skillSelectionSchema = z.strictObject({ skillId: skillIdSchema, version: revision });
export const proposedSkillSchema = z.strictObject({
  sessionId: sessionIdSchema,
  submissionId: eventIdSchema,
  findingKey: findingKeySchema,
  observation: note,
  evidence: note,
});
export const inspectProposalsSchema = z.strictObject({
  findingKey: findingKeySchema.optional(),
  revision: revision.optional(),
  before: revision.optional(),
}).refine(
  ({ findingKey, revision, before }) => (revision === undefined || findingKey !== undefined)
    && (before === undefined || revision !== undefined && before <= revision),
  "Select a group revision before paging its findings.",
);
export const reviewProposalsSchema = z.strictObject({ findingKey: findingKeySchema, revision, taskId: taskIdSchema });
export const loadCuratedSkillSchema = skillSelectionSchema.extend({ sessionId: sessionIdSchema });

const evaluationSchema = z.record(z.string(), z.json()).refine(
  (definition) => JSON.stringify(definition).length <= 12_000,
  "Supply one bounded Axiom evaluation definition.",
);
export type SkillEvaluation = z.infer<typeof evaluationSchema>;

const draftSchema = z.strictObject({
  skillId: skillIdSchema,
  description: summary,
  body: z.string().trim().min(1).max(12_000).transform((text) => text.replaceAll("\r\n", "\n")),
  owner: summary,
  lifecycle: note,
  verification: note,
  evaluation: evaluationSchema,
});
const reuseReference = z.union([skillSelectionSchema, z.strictObject({ ownerReference: summary })]);
const decisionDetails = {
  findingKey: findingKeySchema,
  revision,
  sourceInspected: note,
  rationale: note,
};
export const decideProposalSchema = z.discriminatedUnion("decision", [
  z.strictObject({ ...decisionDetails, decision: z.literal("create"), draft: draftSchema }),
  z.strictObject({ ...decisionDetails, decision: z.literal("update"), draft: draftSchema, previousVersion: revision }),
  z.strictObject({
    ...decisionDetails, decision: z.literal("reuse"),
    reference: reuseReference,
  }),
  z.strictObject({ ...decisionDetails, decision: z.literal("reject") }),
]);

export const decideProposalInputSchema = z.strictObject({
  ...decisionDetails,
  decision: z.enum(["create", "update", "reuse", "reject"]),
  draft: draftSchema.optional(),
  previousVersion: revision.optional(),
  reference: reuseReference.optional(),
}).refine(
  (value) => decideProposalSchema.safeParse(value).success,
  "Create requires a draft. Update requires a draft and current version. Reuse requires a reference. Reject requires a rationale.",
);

export type SkillSelection = z.infer<typeof skillSelectionSchema>;
export interface PublishedSkill extends SkillSelection {
  markdown: string;
  digest: string;
}
type Proposal = z.infer<typeof proposedSkillSchema>;
type Draft = z.infer<typeof draftSchema>;
type Decision = z.infer<typeof decideProposalSchema>;
type Validator = (skill: PublishedSkill, evaluation: SkillEvaluation) => void | Promise<void>;
type Write = "inserted" | "duplicate";
type SkillDecisionReceipt = { findingKey: string; revision: number; decision: Decision["decision"]; skill?: SkillSelection; write: Write };
type WorkflowCommit = (write: () => SkillDecisionReceipt) => SkillDecisionReceipt | Promise<SkillDecisionReceipt>;

interface WorkflowProposal {
  findingKey: string;
  revision: number;
  taskId: string;
  evidenceDigest: string;
  scopeDigest: string;
  reviewId: string;
  decision?: Decision["decision"];
  rationale?: string;
  skill?: SkillSelection;
}

const workflowPrefix = "workflow-";
const workflowKey = /^workflow-[a-f0-9]{55}$/u;

export class SkillCurationError extends Error {
  constructor(readonly code: "forbidden" | "identity_conflict" | "invalid_skill" | "not_found" | "stale_review", message: string) {
    super(message);
  }
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function reviewId(findingKey: string, revision: number): string {
  return "event_skill_review_" + hash(findingKey + "\0" + revision);
}

function selectedPublication(decision?: Decision): SkillSelection | undefined {
  if (decision?.decision === "create" || decision?.decision === "update") {
    return { skillId: decision.draft.skillId, version: decision.decision === "update" ? decision.previousVersion + 1 : 1 };
  }
  if (decision?.decision === "reuse" && "skillId" in decision.reference) return decision.reference;
}

const hostPath = /(?:\b[A-Za-z]:[\\/]|\\\\[^\s\\]+\\|(?:^|[\s"'(])\/(?:home|Users|mnt|private|tmp|var\/log)\/)/im;
const credential = /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-(?:proj-)?|gh[pousr]_)[A-Za-z0-9_-]{16,}|\bBearer\s+[A-Za-z0-9._~-]{24,})/i;
const controls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const privateSession = /\b(?:task|session|principal)_[A-Za-z0-9._-]+\b|\b(?:auth\.json|session\.jsonl)\b/i;

function render(draft: Draft, version: number): PublishedSkill {
  const text = draft.description + "\n" + draft.body;
  if (hostPath.test(text) || credential.test(text) || controls.test(text) || privateSession.test(text)) {
    throw new SkillCurationError("invalid_skill", "Use generic guidance without local paths, credentials or operational records.");
  }
  const markdown = [
    "---", "name: " + draft.skillId, "description: " + JSON.stringify(draft.description),
    "metadata:", "  version: " + JSON.stringify(String(version)), "---", "", draft.body, "",
  ].join("\n");
  return { skillId: draft.skillId, version, markdown, digest: hash(markdown) };
}

export class CuratedSkills {
  readonly #database: DatabaseSync;
  readonly #validate: Validator;

  constructor(options: { directory: string; validate: Validator }) {
    const directory = resolve(options.directory);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.#database = new DatabaseSync(join(directory, "skills.sqlite"), { timeout: 5_000 });
    this.#validate = options.validate;
    try {
      this.#database.exec(
        "CREATE TABLE IF NOT EXISTS skill_findings ("
        + "sequence INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, finding_key TEXT NOT NULL,"
        + "task_id TEXT NOT NULL, payload TEXT NOT NULL, submitted_at TEXT NOT NULL) STRICT;"
        + "CREATE INDEX IF NOT EXISTS skill_findings_by_group ON skill_findings(finding_key, sequence);"
        + "CREATE TABLE IF NOT EXISTS skill_decisions ("
        + "finding_key TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL, "
        + "curator TEXT NOT NULL, decided_at TEXT NOT NULL, PRIMARY KEY (finding_key, revision)) STRICT;"
        + "CREATE TABLE IF NOT EXISTS curated_skills ("
        + "skill_id TEXT NOT NULL, version INTEGER NOT NULL, finding_key TEXT NOT NULL, description TEXT NOT NULL,"
        + "markdown TEXT NOT NULL, digest TEXT NOT NULL, guidance_digest TEXT NOT NULL,"
        + "PRIMARY KEY (skill_id, version)) STRICT;"
        + "CREATE INDEX IF NOT EXISTS curated_skills_by_group ON curated_skills(finding_key);"
        + "CREATE INDEX IF NOT EXISTS curated_skills_by_guidance ON curated_skills(guidance_digest);"
        + "CREATE TABLE IF NOT EXISTS skill_workflow_findings ("
        + "sequence INTEGER PRIMARY KEY REFERENCES skill_findings(sequence), workspace_id TEXT NOT NULL, "
        + "evidence_digest TEXT NOT NULL, scope_digest TEXT NOT NULL) STRICT;"
        + "CREATE INDEX IF NOT EXISTS skill_workflow_findings_by_workspace ON skill_workflow_findings(workspace_id, sequence DESC);",
      );
    } catch (error) {
      this.#database.close();
      throw error;
    }
  }

  close(): void {
    if (this.#database.isOpen) this.#database.close();
  }

  submit(proposal: Proposal, principalId: string, taskId: string): { write: Write; findingKey: string } {
    if (workflowKey.test(proposal.findingKey)) {
      throw new SkillCurationError("forbidden", "Use the local Manager workflow review for this finding group.");
    }
    const id = hash(principalId + "\0" + proposal.submissionId);
    const payload = JSON.stringify({ ...proposal, principalId, taskId });
    return this.#write(() => ({ write: this.#recordFinding(id, proposal.findingKey, taskId, payload).write, findingKey: proposal.findingKey }));
  }

  submitWorkflow(input: { workspaceId: string; taskId: string; scopeDigest: string; evidenceDigest: string }, curator: string) {
    const { workspaceId, taskId, scopeDigest, evidenceDigest } = input;
    const findingKey = workflowPrefix + hash(JSON.stringify([workspaceId, taskId, scopeDigest])).slice(0, 55);
    return this.#write(() => {
      const current = this.#database.prepare(`
        SELECT local.sequence, local.evidence_digest FROM skill_workflow_findings local
        JOIN skill_findings findings USING (sequence) WHERE findings.finding_key = ?
        ORDER BY local.sequence DESC LIMIT 1
      `).get(findingKey);
      if (current?.evidence_digest === evidenceDigest) {
        return { findingKey, revision: Number(current.sequence), write: "duplicate" as const };
      }
      const id = hash(JSON.stringify([findingKey, evidenceDigest, curator, current?.sequence ?? null]));
      const payload = JSON.stringify({
        findingKey, taskId, principalId: curator,
        observation: "An approved local issue observation can inform a reusable intake, delegation and reporting procedure.",
        evidence: "Review the exact classified observation on-device in Manager. Keep provider material in its approved local context.",
      });
      const recorded = this.#recordFinding(id, findingKey, taskId, payload);
      if (recorded.write === "inserted") {
        this.#database.prepare("INSERT INTO skill_workflow_findings VALUES (?, ?, ?, ?)")
          .run(recorded.revision, workspaceId, evidenceDigest, scopeDigest);
      }
      return { ...recorded, findingKey };
    });
  }

  #recordFinding(id: string, findingKey: string, taskId: string, payload: string): { revision: number; write: Write } {
    const previous = this.#database.prepare("SELECT payload, sequence FROM skill_findings WHERE id = ?").get(id);
    if (previous?.payload === payload) return { write: "duplicate", revision: Number(previous.sequence) };
    if (previous) throw new SkillCurationError("identity_conflict", "This submission ID already records a different finding.");
    const inserted = this.#database.prepare(
      "INSERT INTO skill_findings (id, finding_key, task_id, payload, submitted_at) VALUES (?, ?, ?, ?, ?)",
    ).run(id, findingKey, taskId, payload, new Date().toISOString());
    return { write: "inserted", revision: Number(inserted.lastInsertRowid) };
  }

  workflowProposals(workspaceId: string, taskIds: readonly string[]): WorkflowProposal[] {
    const rows = this.#database.prepare(`
      SELECT findings.finding_key, findings.task_id, local.sequence, local.evidence_digest, local.scope_digest, decision.payload
      FROM skill_workflow_findings local JOIN skill_findings findings USING (sequence)
      LEFT JOIN skill_decisions decision ON decision.finding_key = findings.finding_key AND decision.revision = local.sequence
      WHERE local.workspace_id = ? AND findings.task_id IN (SELECT value FROM json_each(?))
      ORDER BY local.sequence DESC LIMIT 32
    `).all(workspaceId, JSON.stringify(taskIds));
    return rows.map((row) => this.#workflowProposal(row));
  }

  workflowProposal(workspaceId: string, findingKey: string, expected: number): WorkflowProposal {
    const row = this.#database.prepare(`
      SELECT findings.finding_key, findings.task_id, local.sequence, local.evidence_digest, local.scope_digest, decision.payload
      FROM skill_workflow_findings local JOIN skill_findings findings USING (sequence)
      LEFT JOIN skill_decisions decision ON decision.finding_key = findings.finding_key AND decision.revision = local.sequence
      WHERE local.workspace_id = ? AND findings.finding_key = ? AND local.sequence = ?
    `).get(workspaceId, findingKey, expected);
    if (!row) throw new SkillCurationError("not_found", "The workflow proposal is unavailable in this workspace.");
    return this.#workflowProposal(row);
  }

  #workflowProposal(row: Record<string, unknown>): WorkflowProposal {
    const decision = row.payload ? decideProposalSchema.parse(JSON.parse(String(row.payload))) : undefined;
    const skill = selectedPublication(decision);
    const findingKey = String(row.finding_key);
    const revision = Number(row.sequence);
    return {
      findingKey, revision, taskId: String(row.task_id), reviewId: reviewId(findingKey, revision),
      evidenceDigest: String(row.evidence_digest), scopeDigest: String(row.scope_digest),
      ...(decision && { decision: decision.decision, rationale: decision.rationale }), ...(skill && { skill }),
    };
  }

  publishedOwner(skillId: string): (SkillSelection & { findingKey: string; workflow: boolean }) | undefined {
    const row = this.#database.prepare(
      "SELECT version, finding_key, EXISTS (SELECT 1 FROM skill_workflow_findings local "
      + "JOIN skill_findings findings USING (sequence) WHERE findings.finding_key = curated_skills.finding_key) AS workflow "
      + "FROM curated_skills WHERE skill_id = ? ORDER BY version DESC LIMIT 1",
    ).get(skillId);
    if (row) {
      return { skillId, version: Number(row.version), findingKey: String(row.finding_key), workflow: row.workflow === 1 };
    }
  }

  inspect(input: z.infer<typeof inspectProposalsSchema>, taskIds: readonly string[], includeDecisions: boolean) {
    const { findingKey, revision, before } = input;
    const tasks = JSON.stringify(taskIds);
    const groups = this.#database.prepare(
      "SELECT finding_key AS findingKey, MAX(sequence) AS revision, COUNT(*) AS total "
      + "FROM skill_findings WHERE task_id IN (SELECT value FROM json_each(?)) "
      + "AND (? IS NULL OR finding_key = ?) AND (? IS NULL OR sequence <= ?) "
      + "GROUP BY finding_key ORDER BY revision DESC LIMIT 50",
    ).all(tasks, findingKey ?? null, findingKey ?? null, revision ?? null, revision ?? null);
    if (findingKey === undefined) return { groups };
    const group = groups[0];
    if (group === undefined) throw new SkillCurationError("not_found", "The scoped proposal group is unavailable.");
    if (includeDecisions) this.#groupAccess(findingKey, taskIds);

    // A reviewer with a narrower task grant may have fewer findings within the pinned revision.
    const snapshot = revision ?? Number(group.revision);
    const pageSize = 50;
    const rows = this.#database.prepare(
      "SELECT sequence, payload, submitted_at FROM skill_findings WHERE finding_key = ? AND sequence <= ? "
      + "AND (? IS NULL OR sequence < ?) AND task_id IN (SELECT value FROM json_each(?)) "
      + "ORDER BY sequence DESC LIMIT ?",
    ).all(findingKey, snapshot, before ?? null, before ?? null, tasks, pageSize + 1);
    const findings = rows.slice(0, pageSize).map(({ payload, submitted_at }) => ({
      ...JSON.parse(String(payload)), submittedAt: submitted_at,
    }));
    const nextBefore = rows.length > pageSize ? Number(rows[pageSize - 1].sequence) : undefined;
    const decisions = includeDecisions ? this.#database.prepare(`
      SELECT decisions.payload, decisions.curator, decisions.decided_at, local.sequence AS workflow
      FROM skill_decisions decisions LEFT JOIN skill_workflow_findings local ON local.sequence = decisions.revision
      WHERE decisions.finding_key = ? AND decisions.revision <= ? ORDER BY decisions.revision DESC LIMIT 50
    `).all(findingKey, snapshot).map(({ payload, curator, decided_at, workflow }) => {
      const decision = decideProposalSchema.parse(JSON.parse(String(payload)));
      if (workflow !== null) {
        const skill = selectedPublication(decision);
        return { findingKey: decision.findingKey, revision: decision.revision, decision: decision.decision, skill, decidedAt: decided_at };
      }
      return { ...decision, curator, decidedAt: decided_at };
    }) : [];
    return { group: { ...group, revision: snapshot, findings, decisions, ...(nextBefore !== undefined && { nextBefore }) } };
  }

  catalog() {
    return this.#database.prepare(
      "SELECT skill_id AS skillId, MAX(version) AS version, description FROM curated_skills "
      + "GROUP BY skill_id ORDER BY skill_id LIMIT 100",
    ).all();
  }

  read({ skillId, version }: SkillSelection): PublishedSkill {
    const row = this.#database.prepare(
      "SELECT markdown, digest FROM curated_skills WHERE skill_id = ? AND version = ?",
    ).get(skillId, version);
    if (!row) throw new SkillCurationError("not_found", "The requested published skill version is unavailable.");
    const markdown = String(row.markdown);
    const digest = String(row.digest);
    if (hash(markdown) !== digest) throw new SkillCurationError("invalid_skill", "The published skill failed its integrity check.");
    return { skillId, version, markdown, digest };
  }

  review(findingKey: string, expected: number, taskIds: readonly string[], taskId: string): string {
    this.#currentGroup(findingKey, expected, taskIds);
    if (!this.#database.prepare("SELECT 1 FROM skill_findings WHERE finding_key = ? AND task_id = ?").get(findingKey, taskId)) {
      throw new SkillCurationError("forbidden", "The review task does not have a finding in this group.");
    }
    return reviewId(findingKey, expected);
  }

  async decide(decision: Decision, curator: string, taskIds: readonly string[], workflowCommit?: WorkflowCommit,
    authorizeCommit?: () => void): Promise<SkillDecisionReceipt> {
    const { findingKey, revision: expected } = decision;
    if (workflowKey.test(findingKey) && !workflowCommit) {
      throw new SkillCurationError("forbidden", "Review and decide this exact local workflow evidence in Manager.");
    }
    this.#groupAccess(findingKey, taskIds);
    const payload = JSON.stringify(decision);
    let publication: PublishedSkill | undefined;
    if (decision.decision === "create" || decision.decision === "update") {
      publication = render(decision.draft, decision.decision === "create" ? 1 : decision.previousVersion + 1);
      await this.#validate(publication, decision.draft.evaluation);
    }
    const commit = () => this.#write((): SkillDecisionReceipt => {
      this.#groupAccess(findingKey, taskIds);
      const existing = this.#database.prepare(
        "SELECT payload FROM skill_decisions WHERE finding_key = ? AND revision = ?",
      ).get(findingKey, expected);
      const skill = publication ? { skillId: publication.skillId, version: publication.version } : undefined;
      const receipt = { findingKey, revision: expected, decision: decision.decision, ...(skill && { skill }) };
      if (existing?.payload === payload) return { ...receipt, write: "duplicate" as const };
      if (existing) throw new SkillCurationError("identity_conflict", "This proposal revision has already been decided.");
      this.#currentGroup(findingKey, expected, taskIds);

      if (decision.decision === "create" || decision.decision === "update") {
        this.#publish(decision, publication!);
      } else if (decision.decision === "reuse" && "skillId" in decision.reference) {
        this.read(decision.reference);
      }
      this.#database.prepare(
        "INSERT INTO skill_decisions (finding_key, revision, payload, curator, decided_at) VALUES (?, ?, ?, ?, ?)",
      ).run(findingKey, expected, payload, curator, new Date().toISOString());
      return { ...receipt, write: "inserted" as const };
    }, authorizeCommit);
    return workflowCommit ? workflowCommit(commit) : commit();
  }

  #publish(decision: Extract<Decision, { decision: "create" | "update" }>, skill: PublishedSkill): void {
    const guidanceDigest = hash(decision.draft.description + "\0" + decision.draft.body);
    const previous = this.#database.prepare(
      "SELECT version, guidance_digest, finding_key FROM curated_skills WHERE skill_id = ? ORDER BY version DESC LIMIT 1",
    ).get(skill.skillId);
    const duplicate = this.#database.prepare(
      "SELECT 1 FROM curated_skills WHERE guidance_digest = ? AND skill_id <> ?",
    ).get(guidanceDigest, skill.skillId);
    if (duplicate) throw new SkillCurationError("invalid_skill", "This guidance already has a published owner.");
    if (decision.decision === "create") {
      const knownGroup = this.#database.prepare("SELECT 1 FROM curated_skills WHERE finding_key = ?").get(decision.findingKey);
      if (previous || knownGroup) {
        throw new SkillCurationError("identity_conflict", "Use the existing skill or update its most recent version.");
      }
    } else {
      if (previous?.version !== decision.previousVersion) {
        throw new SkillCurationError("stale_review", "The current published skill version has changed.");
      }
      if (previous.finding_key !== decision.findingKey) {
        throw new SkillCurationError("identity_conflict", "The published skill is owned by another finding group.");
      }
      if (previous.guidance_digest === guidanceDigest) {
        throw new SkillCurationError("invalid_skill", "Reuse the current version when the guidance has no changes.");
      }
    }
    this.#database.prepare(
      "INSERT INTO curated_skills (skill_id, version, finding_key, description, markdown, digest, guidance_digest) "
      + "VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(skill.skillId, skill.version, decision.findingKey, decision.draft.description, skill.markdown, skill.digest, guidanceDigest);
  }

  #groupAccess(findingKey: string, taskIds: readonly string[]): number {
    const row = this.#database.prepare(
      "SELECT MAX(sequence) AS revision, COUNT(*) AS total, "
      + "SUM(task_id IN (SELECT value FROM json_each(?))) AS visible FROM skill_findings WHERE finding_key = ?",
    ).get(JSON.stringify(taskIds), findingKey);
    if (!row?.total) throw new SkillCurationError("not_found", "The proposal group is unavailable.");
    if (row.visible !== row.total) throw new SkillCurationError("forbidden", "The proposal group is outside the curator's current task scope.");
    return Number(row.revision);
  }

  #currentGroup(findingKey: string, expected: number, taskIds: readonly string[]): void {
    if (this.#groupAccess(findingKey, taskIds) !== expected || this.#database.prepare(
      "SELECT 1 FROM skill_decisions WHERE finding_key = ? AND revision = ?",
    ).get(findingKey, expected)) {
      throw new SkillCurationError("stale_review", "The proposal group has changed. Inspect its current evidence before reviewing.");
    }
  }

  #write<T>(operation: () => T, authorizeCommit?: () => void): T {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      authorizeCommit?.();
      this.#database.exec("COMMIT");
      return result;
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }
}
