import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { ApprovalError } from "@praxis/approvals";
import { localOperatorGuard, readOperatorJson } from "@praxis/approvals/http";
import { workspaceIdSchema } from "@praxis/contracts";
import type { WorkspaceId } from "@praxis/contracts";
import { currentKnowledgeEvidence, knowledgeConfirmSchema, knowledgeRefreshSchema, knowledgeRepositoryId, MemoryError, mcpAuthoritySchema,
  ProjectMemory, registeredKnowledgeRoots, workspaceKnowledgeDirectory } from "@praxis/mcp";
import type { KnowledgeRecord, KnowledgeSnapshot } from "@praxis/mcp";
import { readSettings, settingsPath } from "@praxis/settings";
import { OperationalStore, WorkspaceRegistryError } from "@praxis/state";
import { z } from "zod";
import { indexKnowledge } from "./knowledge-facts.js";
import { inspectRegisteredGit } from "./knowledge-git.js";
import type { Registry } from "./models/project-knowledge.model.js";

const prefix = "/api/project-knowledge";
const paths = new Set([`${prefix}/read`, `${prefix}/refresh`, `${prefix}/confirm`]);
const readRequest = z.strictObject({ workspaceId: workspaceIdSchema, repositoryId: knowledgeRepositoryId.nullable() });

class KnowledgeError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

function input<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new KnowledgeError(400, "invalid_input", "Choose a registered repository and checkout.");
  return result.data;
}

function send(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
}

function unavailable() {
  return new KnowledgeError(409, "source_unavailable", "The registered Git revision could not be inspected. Check the checkout and local Git installation, then retry.");
}

function scope(registry: Registry, workspaceId: WorkspaceId) {
  const workspace = registry.requireSelected(workspaceId);
  const repositories = registry.repositoriesFor(workspaceId);
  const directory = workspaceKnowledgeDirectory(workspace.root);
  const memory = new ProjectMemory(directory);
  const read = (ids: string[]) => memory.knowledge({ workspaceId, repositoryIds: ids.map((id) => knowledgeRepositoryId.parse(id)) });
  const evidence = (snapshots: readonly KnowledgeSnapshot[]) =>
    currentKnowledgeEvidence(registry, workspaceId, registry.repositoriesFor(workspaceId), snapshots);
  const snapshotEvidence = (snapshot: KnowledgeSnapshot) => {
    const targets = [...new Set(snapshot.facts.flatMap(({ targetSource }) => targetSource ? [targetSource.repositoryId] : []))];
    return evidence([snapshot, ...read(targets).map(({ current }) => current)]);
  };
  return { workspace, repositories, directory, memory, read, evidence, snapshotEvidence };
}

function view(current: ReturnType<typeof scope>, record?: KnowledgeRecord) {
  const { workspace, repositories } = current;
  const inspection = record?.current;
  const evidence = inspection && current.snapshotEvidence(inspection);
  const facts = inspection && evidence ? inspection.facts.filter((fact) => evidence.factCurrent(inspection, fact)) : [];
  return {
    workspace: { id: workspace.id, name: workspace.name }, repositories,
    inspection: inspection ? { repositoryId: inspection.repositoryId, checkoutId: inspection.checkoutId, commit: inspection.commit,
      fingerprint: inspection.fingerprint, inspectedAt: inspection.inspectedAt, fresh: evidence?.sources.has(inspection.repositoryId) ?? false,
      needsRefresh: facts.length !== inspection.facts.length } : null,
    facts,
    superseded: record?.superseded.map((entry) => ({ commit: entry.commit, inspectedAt: entry.inspectedAt })) ?? [],
  };
}

async function refreshKnowledge(registry: Registry, current: ReturnType<typeof scope>,
  repositoryId: KnowledgeSnapshot["repositoryId"], checkoutId: KnowledgeSnapshot["checkoutId"],
  signal: AbortSignal, requireScope: () => void) {
  const workspaceId = current.workspace.id;
  const repo = current.repositories.find(({ id }) => id === repositoryId);
  const registered = registry.registeredCheckout(workspaceId, repositoryId, checkoutId);
  if (!repo || !registered) throw new KnowledgeError(404, "not_found", "The checkout is outside the selected workspace repository.");
  const roots = registeredKnowledgeRoots(registered.path, repo.checkouts, current.repositories.flatMap(({ checkouts }) => checkouts));
  const checkout = { ...registered, roots };
  const prior = current.read([repositoryId])[0];
  const peerRecords = current.read(current.repositories.filter(({ id }) => id !== repositoryId).slice(0, 24).map(({ id }) => id));
  const previous = [...current.evidence(peerRecords.map(({ current }) => current)).sources.values()];
  const snapshot = await inspectRegisteredGit(checkout, (git) => indexKnowledge({ ...git, workspaceId, repositoryId, checkoutId,
    alias: registered.alias, previous, repositories: current.repositories }), signal).catch(() => { throw unavailable(); });
  return current.memory.publishKnowledge(snapshot, prior?.current.fingerprint, () => {
    requireScope();
    const evidence = current.snapshotEvidence(snapshot);
    if (!evidence.sources.has(repositoryId)) throw unavailable();
    if (snapshot.facts.some((fact) => !evidence.factCurrent(snapshot, fact))) {
      throw new KnowledgeError(409, "source_changed", "The relationship evidence changed during the refresh. Retry to inspect the current sources.");
    }
  });
}

export async function managerKnowledgeBriefing(
  registry: Registry, workspaceId: WorkspaceId, readMemoryChoice: () => boolean, verifyScope: () => void, signal: AbortSignal,
  batch = 0,
) {
  verifyScope();
  const enabled = readMemoryChoice();
  const current = scope(registry, workspaceId);
  const registryView = JSON.stringify(current.repositories);
  const width = 8;
  const total = current.repositories.length;
  const offset = total ? (batch * width) % total : 0;
  const candidates = current.repositories.slice(offset).concat(current.repositories.slice(0, offset)).slice(0, 3 * width);
  const known = enabled
    ? current.evidence(current.read(candidates.map(({ id }) => id)).map(({ current }) => current)).sources
    : new Map();
  const window = candidates.sort((left, right) => Number(known.has(left.id)) - Number(known.has(right.id))).slice(0, width);
  const verify = () => {
    verifyScope();
    if (readMemoryChoice() !== enabled) {
      throw new KnowledgeError(409, "choice_changed", "The engineering memory choice changed. Retry /init using the saved setting.");
    }
    if (JSON.stringify(registry.repositoriesFor(workspaceId)) !== registryView) throw unavailable();
  };
  const observed: ({ alias: string; status: "examined"; snapshot: KnowledgeSnapshot }
    | { alias: string; status: "unavailable" | "not inspected" })[] = [];
  const inspectionSignal = AbortSignal.any([signal, AbortSignal.timeout(18_000)]);
  for (const { id, alias, checkouts } of window) {
    verify();
    inspectionSignal.throwIfAborted();
    if (!enabled) {
      observed.push({ alias, status: "not inspected" });
      continue;
    }
    // Use the first registered checkout in the registry's stable path order.
    const checkout = checkouts[0];
    try {
      if (!checkout) {
        observed.push({ alias, status: "unavailable" });
        continue;
      }
      const { current: snapshot } = await refreshKnowledge(registry, current, knowledgeRepositoryId.parse(id),
        knowledgeRefreshSchema.shape.checkoutId.parse(checkout.id), inspectionSignal,
        () => { inspectionSignal.throwIfAborted(); verify(); });
      observed.push({ alias, status: "examined", snapshot });
    } catch {
      verify();
      inspectionSignal.throwIfAborted();
      observed.push({ alias, status: "unavailable" });
    }
  }
  const examined = observed.flatMap((observation) => observation.status === "examined" ? [observation.snapshot] : []);
  const verifyEvidence = () => {
    verify();
    const evidence = current.evidence(examined);
    if (evidence.sources.size !== examined.length) throw unavailable();
    return evidence;
  };
  const evidence = verifyEvidence();
  const sources = observed.map((entry) => {
    if (entry.status !== "examined") return entry;
    const { alias, status, snapshot } = entry;
    const facts = snapshot.facts.filter((fact) =>
      // The purpose fact can quote README prose. Send the deterministic summaries and their citations.
      fact.category !== "alias" && fact.category !== "purpose" && evidence.factCurrent(snapshot, fact)).slice(0, 8)
      .map(({ category, status, source, summary }) => ({
        category, status, path: source.path, commit: source.commit, summary: summary.slice(0, 200),
      }));
    return { alias, status, commit: snapshot.commit, facts };
  });
  return { data: { workspace: current.workspace.name, engineeringMemory: enabled ? "enabled" : "declined",
    registeredRepositories: total, includedRepositories: sources.length, examinedRepositories: examined.length, sources }, verify: verifyEvidence };
}

export function workerKnowledgeFacts(registry: Registry, workspaceId: WorkspaceId, repositoryId: string, checkoutId: string, revision: string) {
  registry.requireSelected(workspaceId);
  try {
    const current = scope(registry, workspaceId);
    const snapshot = current.read([repositoryId])[0]?.current;
    if (snapshot?.checkoutId !== checkoutId || snapshot.commit !== revision) return [];
    const evidence = current.snapshotEvidence(snapshot);
    return snapshot.facts.filter((fact) => fact.category !== "alias" && fact.category !== "purpose" &&
      evidence.factCurrent(snapshot, fact)).slice(0, 6).map(({ category, summary, source }) => ({
        category, summary: summary.slice(0, 200), path: source.path, revision: source.commit,
      }));
  } catch (error) {
    if (error instanceof WorkspaceRegistryError) throw error;
    return [];
  }
}

export function projectKnowledgeRoutesFromEnv() {
  const { PRAXIS_OPERATOR_TOKEN_DIGEST: digest, PRAXIS_MCP_CONFIG_FILE: authorityFile } = process.env;
  if (!digest || !authorityFile) return;
  const operator = localOperatorGuard(digest);
  let active: { database: string; store: OperationalStore } | undefined;
  let inspecting = false;

  async function registry() {
    const config = mcpAuthoritySchema.parse(JSON.parse(await readFile(authorityFile!, "utf8")));
    const database = resolve(config.database);
    if ((active && active.database !== database) || config.grants.some(({ tokenDigest }) => tokenDigest === digest)) {
      throw new KnowledgeError(503, "authority_changed", "The local project knowledge authority is unavailable.");
    }
    active ??= { database, store: new OperationalStore(database) };
    return active.store.workspaces;
  }

  async function operation(path: string, body: unknown, response: ServerResponse) {
    const workspaceRegistry = await registry();
    if (path === `${prefix}/read`) {
      const request = input(readRequest, body);
      const current = scope(workspaceRegistry, request.workspaceId);
      const repositoryId = request.repositoryId;
      if (repositoryId !== null && !current.repositories.some(({ id }) => id === repositoryId)) {
        throw new KnowledgeError(404, "not_found", "The repository is outside the selected workspace.");
      }
      return view(current, repositoryId === null ? undefined : current.read([repositoryId])[0]);
    }

    const confirmation = path === `${prefix}/confirm` ? input(knowledgeConfirmSchema, body) : undefined;
    const request = confirmation ?? input(knowledgeRefreshSchema, body);
    const { workspaceId, repositoryId, checkoutId } = request;
    const current = scope(workspaceRegistry, workspaceId);
    const repo = current.repositories.find(({ id }) => id === repositoryId);
    const registered = workspaceRegistry.registeredCheckout(workspaceId, repositoryId, checkoutId);
    if (!repo || !registered) throw new KnowledgeError(404, "not_found", "The checkout is outside the selected workspace repository.");
    const prior = current.read([repositoryId])[0];
    const signal = AbortSignal.timeout(10_000);
    const requireScope = () => {
      const found = workspaceRegistry.registeredCheckout(workspaceId, repositoryId, checkoutId);
      if (response.destroyed || JSON.stringify(found) !== JSON.stringify(registered)
        || workspaceKnowledgeDirectory(current.workspace.root) !== current.directory) {
        throw new KnowledgeError(409, "scope_changed", "The selected repository changed. Reload and retry.");
      }
    };
    if (confirmation) {
      const assertConfirmable = () => {
        const saved = prior?.current;
        if (!saved) throw new KnowledgeError(409, "source_changed", "Refresh the Git revision before confirming evidence.");
        const evidence = current.snapshotEvidence(saved);
        const fact = saved.facts.find(({ id }) => id === confirmation.factId);
        if (!evidence.sources.has(repositoryId) || (fact && !evidence.factCurrent(saved, fact))) {
          throw new KnowledgeError(409, "source_changed", "Refresh the affected Git sources before confirming evidence.");
        }
      };
      assertConfirmable();
      return view(current, await current.memory.confirmKnowledge({ workspaceId, repositoryIds: [repositoryId] }, repositoryId,
        checkoutId, confirmation.fingerprint, confirmation.factId, () => {
          requireScope();
          assertConfirmable();
        }));
    }

    if (inspecting) throw new KnowledgeError(409, "busy", "Another project knowledge refresh is running.");
    inspecting = true;
    try {
      return view(current, await refreshKnowledge(workspaceRegistry, current, repositoryId, checkoutId, signal, requireScope));
    } finally { inspecting = false; }
  }

  async function serve(request: IncomingMessage, response: ServerResponse) {
    const path = request.url ?? "";
    if (!paths.has(path)) return false;
    const denied = operator(request);
    try {
      if (denied) throw new KnowledgeError(denied.status, "operator_required", denied.error);
      if (request.method !== "POST") {
        response.setHeader("Allow", "POST");
        throw new KnowledgeError(405, "method_denied", "Use the authenticated project knowledge action.");
      }
      if (!(await readSettings(settingsPath())).memory.enabled) throw new KnowledgeError(403, "disabled", "Enable engineering memory to view or refresh project knowledge.");
      const result = await operation(path, await readOperatorJson(request), response);
      if (!response.destroyed) send(response, 200, result);
    } catch (error) {
      if (response.destroyed) return true;
      if (error instanceof KnowledgeError) send(response, error.status, { code: error.code, error: error.message });
      else if (error instanceof WorkspaceRegistryError || error instanceof MemoryError) {
        send(response, error.code === "not_found" ? 404 : 409, { code: error.code, error: error.message });
      } else if (error instanceof ApprovalError) send(response, 400, { code: "invalid_input", error: error.message });
      else send(response, 503, { code: "unavailable", error: "The registered project knowledge is unavailable." });
    }
    return true;
  }
  return { serve, close: () => active?.store.close() };
}
