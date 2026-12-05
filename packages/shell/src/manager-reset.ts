import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ManagerHandover, ManagerResetScope } from "./manager-conversation.js";
import { readManagerInitSettings } from "./manager-onboarding.js";

export const managerGenerationHeader = "praxis-manager-generation";

type WorkspaceScope = {
  binding: string;
  handover?: ManagerHandover;
  verify(): void;
};

export type ReadManagerResetScope = () => Promise<WorkspaceScope>;

export class ManagerResetScopeError extends Error {
  constructor() {
    super("Praxis could not reverify the Manager profile and selected workspace. Reopen Manager before retrying.");
  }
}

export class ManagerHandoverUncertainError extends Error {
  constructor() {
    super("The first Manager turn is still unresolved. Check the original Hermes run before retrying.");
  }
}
export async function foregroundResetScope(
  settingsFile: string, profile: string, gateway: string, readWorkspace?: ReadManagerResetScope,
): Promise<ManagerResetScope> {
  let workspace: WorkspaceScope | undefined;
  try { workspace = await readWorkspace?.(); }
  catch { throw new ManagerResetScopeError(); }
  const binding = createHash("sha256").update(JSON.stringify([gateway, workspace?.binding ?? null])).digest("hex");
  function verify() {
    try {
      workspace?.verify();
      if (readManagerInitSettings(settingsFile).manager.profile === profile) return;
    } catch { /* Treat unavailable workspace or profile evidence as a scope refusal. */ }
    throw new ManagerResetScopeError();
  }
  verify();
  return { binding, handover: workspace?.handover, verify };
}

export function resetRequest(request: IncomingMessage, fallbackGeneration: string) {
  const key = request.headers["idempotency-key"];
  const generation = request.headers[managerGenerationHeader];
  if (key === undefined && generation === undefined) return { key: randomUUID(), generation: fallbackGeneration };
  if (typeof key !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(key) ||
      typeof generation !== "string" || !/^[a-f0-9]{64}$/.test(generation)) return;
  return { key, generation };
}

export function sendResetReceipt(response: ServerResponse, generation: string) {
  response.writeHead(204, { "Cache-Control": "no-store", [managerGenerationHeader]: generation }).end();
}

export function handoverText(handover: ManagerHandover) {
  return `

Praxis foreground handover recorded at reset.
Selected workspace: ${handover.workspaceId}
Registered repositories: ${handover.repositories}
Workspace initialization: ${handover.initialization}
Recheck current workspace work and Activity through your authorized Praxis tools before acting.`;
}
