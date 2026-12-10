import type { ImportTarget } from "@praxis/contracts";
import type { OperationalStore } from "@praxis/state";
import type { verifyJiraMcpIntake } from "../mcp-import.js";

export type Tool = "getAccessibleAtlassianResources" | "atlassianUserInfo" | "getJiraIssue";

export type Session = { call(tool: Tool, args: Record<string, unknown>): Promise<unknown>; close(): void };

export type LoadJiraMcpImport = () => Promise<{
  site: string; cloudId: string; launcherIdentity?: string; open(signal: AbortSignal): Promise<Session>;
} | undefined>;

export type Scope = { projectId: string; issueKey: string };

export type Candidate = NonNullable<Awaited<ReturnType<LoadJiraMcpImport>>>;

export type VerifyHeldJiraImport = (store: OperationalStore, target: ImportTarget) => ReturnType<typeof verifyJiraMcpIntake>;

export type HeldJiraImportProof = NonNullable<Awaited<ReturnType<VerifyHeldJiraImport>>>;
