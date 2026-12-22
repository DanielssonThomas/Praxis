import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import { isAbsolute, join, parse, resolve } from "node:path";
import { readFileSync as readAuthorityFileSync } from "node:fs";
import { ApprovalError } from "@praxis/approvals";
import { localOperatorGuard, readOperatorJson } from "@praxis/approvals/http";
import { contractVersion, createWorkspaceSchema, operationIdSchema, relocationDigestSchema, relocationIdSchema,
  workspaceIdSchema } from "@praxis/contracts";
import type { WorkspaceId } from "@praxis/contracts";
import { mcpAuthoritySchema } from "@praxis/mcp";
import { OperationalStore, WorkspaceRegistryError, WorkspaceRelocationConflict } from "@praxis/state";
import type { SystemHealthCheck } from "@praxis/state";
import { z } from "zod";
import { gitDirectoryAnchor, gitDirectoryAnchorSync, readGitLayout } from "../git-layout.js";
import { DiscoveryRequestError, WorkspaceDiscovery } from "./discovery.js";
import type { ReadManagerResetScope } from "../manager/models/reset.model.js";
import { decideRelocation, proposeRelocation, recoverRelocation, RelocationError } from "./relocation.js";
import { observeWorkspaceStorage, WorkspaceObservationChanged } from "./storage.js";
import { managerReviewFence } from "../worker/review-scope.js";
import type { ProveSharedManagerReview } from "../worker/models/review-scope.model.js";

const route = "/api/workspaces";
const discoveryRoute = `${route}/discovery`;
const relocationRoute = `${route}/relocation`;
const storageRoute = `${route}/storage`;
const storageReviewRoute = `${storageRoute}/review`;
const paths = new Set([route, storageRoute, storageReviewRoute, `${route}/create`, `${route}/select`, `${route}/onboarding`,
  discoveryRoute, `${discoveryRoute}/scan`, `${discoveryRoute}/cancel`, `${discoveryRoute}/register`,
  relocationRoute, `${relocationRoute}/plan`, `${relocationRoute}/decision`, `${relocationRoute}/recover`]);
const selectSchema = z.strictObject({ id: workspaceIdSchema });
const storageInput = z.strictObject({ workspaceId: workspaceIdSchema, refresh: z.boolean().default(false) });
const storageDecision = z.strictObject({ workspaceId: workspaceIdSchema, receiptId: operationIdSchema,
  digest: z.string().regex(/^[0-9a-f]{64}$/), choice: z.enum(["approve", "deny"]) });
const choiceSchema = selectSchema.extend({ decision: z.enum(["defer", "resume"]) });
const draftSchema = selectSchema.extend({ scanId: z.uuid() });
const scanSchema = draftSchema.extend({ roots: z.array(z.string().min(1).max(800).refine((path) => !/[\u0000-\u001f]/.test(path))).min(1).max(4) });
const registrationLimit = 24;
const registrationSchema = draftSchema.extend({ entries: z.array(z.strictObject({
  candidate: z.uuid(), alias: z.string().trim().min(1).max(64).regex(/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u),
})).min(1).max(registrationLimit) });
const relocationRequest = selectSchema.extend({
  repositoryId: z.templateLiteral(["repository_", z.uuid()]),
  checkoutId: z.templateLiteral(["checkout_", z.uuid()]),
});
const exactPlan = selectSchema.extend({ planId: relocationIdSchema, digest: relocationDigestSchema });
const relocationDecision = exactPlan.extend({ choice: z.enum(["leave_in_place", "move"]) });
const relocationRecovery = exactPlan.extend({ choice: z.enum(["verify", "restore"]) });

class WorkspaceRequestError extends Error {
  constructor(readonly status: number, message: string, readonly emptyFoldersKept = false) { super(message); }
}

function send(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
}

function locations(root: string) {
  const managed = join(root, "praxis");
  return {
    managed,
    folders: {
      checkouts: join(managed, "worktrees"), cache: join(managed, "cache"), knowledge: join(managed, "knowledge"),
      state: join(managed, "state"), artifacts: join(managed, "artifacts"),
    },
  };
}

async function canonicalPath(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (error) {
    const { dir, base } = parse(path);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !base) throw error;
    return join(await canonicalPath(dir), base);
  }
}

async function workspaceRoot(value: string): Promise<string> {
  // On Windows a single leading separator still depends on the process's current drive.
  const volume = parse(value).root;
  if (!isAbsolute(value) || (process.platform === "win32" && volume.length === 1)) {
    throw new WorkspaceRequestError(400, "Choose an absolute workspace folder.");
  }
  try { return await canonicalPath(resolve(value)); }
  catch { throw new WorkspaceRequestError(400, "Praxis could not resolve the workspace folder."); }
}

async function prepareRoot(root: string): Promise<boolean> {
  let created = false;
  try {
    created = await mkdir(root, { recursive: true, mode: 0o700 }) !== undefined;
    if (await realpath(root) !== root) throw new Error("The workspace folder changed during setup.");
    const { managed, folders } = locations(root);
    for (const path of [managed, ...Object.values(folders)]) {
      try {
        await mkdir(path, { mode: 0o700 });
        created = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      // lstat rejects symlinks and junctions in the managed locations.
      if (!(await lstat(path)).isDirectory()) throw new Error("Managed workspace location is redirected.");
    }
    return created;
  } catch {
    throw new WorkspaceRequestError(400, "Choose a writable workspace folder with physical Praxis-managed locations."
      + (created ? " Empty folders created for this attempt were kept." : ""), created);
  }
}

async function rootReady(root: string): Promise<boolean> {
  const { managed, folders } = locations(root);
  try {
    if (await realpath(root) !== root) return false;
    return (await Promise.all([managed, ...Object.values(folders)].map((path) => lstat(path))))
      .every((directory) => directory.isDirectory());
  } catch { return false; }
}

function input<T>(schema: z.ZodType<T>, body: unknown, message: string): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new WorkspaceRequestError(400, message);
  return parsed.data;
}

export function workspaceRoutesFromEnv(proveShared?: ProveSharedManagerReview) {
  const { PRAXIS_OPERATOR_TOKEN_DIGEST: digest, PRAXIS_MCP_CONFIG_FILE: authorityFile } = process.env;
  if (!digest || !authorityFile) return;
  const operator = localOperatorGuard(digest);
  const configuredAuthority = authorityFile;
  let active: { database: string; store: OperationalStore } | undefined;
  const discovery = new WorkspaceDiscovery();
  const storageActive = new Set<string>();

  function authorityDatabase(content: string) {
    const current = mcpAuthoritySchema.parse(JSON.parse(content));
    const database = resolve(current.database);
    if ((active && active.database !== database) || current.grants.some(({ tokenDigest }) => tokenDigest === digest)) {
      throw new WorkspaceRequestError(503, "The workspace authority is unavailable.");
    }
    return { database, grants: current.grants };
  }

  function currentAuthority() {
    return authorityDatabase(readFileSync(configuredAuthority, "utf8")).grants;
  }

  async function loadRegistry() {
    const { database } = authorityDatabase(await readFile(configuredAuthority, "utf8"));
    active ??= { database, store: new OperationalStore(database) };
    return active.store.workspaces;
  }

  async function establishedExistingWorkspace(registry: OperationalStore["workspaces"], signal?: AbortSignal) {
    const { selected } = registry.snapshot();
    if (selected?.mode !== "existing" || selected.onboarding.discovery !== "ready") return;
    const { id, root } = selected;
    if (!await rootReady(root)) return;
    const rootAnchor = await gitDirectoryAnchor(root);
    if (!rootAnchor) return;
    const checkouts = registry.repositoriesFor(id).flatMap(({ id: repositoryId, checkouts }) =>
      checkouts.map(({ id: checkoutId }) => ({ repositoryId, checkoutId })));
    const deadline = signal ?? AbortSignal.timeout(700);
    for (const { repositoryId, checkoutId } of checkouts.slice(0, registrationLimit)) {
      if (deadline.aborted) return;
      const checkout = registry.registeredCheckout(id, repositoryId, checkoutId);
      if (!checkout?.checkoutAnchor || !checkout.repositoryAnchor) continue;
      const { path, repositoryAnchor, checkoutAnchor, checkoutRootAnchor } = checkout;
      const markerPath = join(path, ".git");
      const marker = await lstat(markerPath, { bigint: true }).catch(() => undefined);
      if (!marker) continue;
      const layout = await readGitLayout(path, ".git", [path], deadline, { repositoryAnchor, checkoutAnchor, checkoutRootAnchor })
        .catch(() => undefined);
      if (!layout) continue;
      if (deadline.aborted) return;
      const directories = [
        [root, rootAnchor], [path, checkoutRootAnchor], [layout.gitDirectory, checkoutAnchor], [layout.commonDirectory, repositoryAnchor],
      ] as const;
      const { managed, folders } = locations(root);
      const verify = () => {
        authorityDatabase(readAuthorityFileSync(configuredAuthority, "utf8"));
        const current = registry.requireSelected(id);
        const registered = registry.registeredCheckout(id, repositoryId, checkoutId);
        const currentMarker = lstatSync(markerPath, { bigint: true });
        if (current.root !== root || current.onboarding.discovery !== "ready" ||
            registered?.path !== path || registered.checkoutRootAnchor !== checkoutRootAnchor ||
            registered.checkoutAnchor !== checkoutAnchor || registered.repositoryAnchor !== repositoryAnchor ||
            currentMarker.dev !== marker.dev || currentMarker.ino !== marker.ino ||
            currentMarker.birthtimeNs !== marker.birthtimeNs || (marker.isFile() &&
              (currentMarker.ctimeNs !== marker.ctimeNs || currentMarker.mtimeNs !== marker.mtimeNs || currentMarker.size !== marker.size)) ||
            directories.some(([directory, anchor]) =>
              realpathSync(directory) !== directory || gitDirectoryAnchorSync(directory) !== anchor) ||
            ![managed, ...Object.values(folders)].every((directory) => lstatSync(directory).isDirectory())) {
          throw new WorkspaceRequestError(409, "The selected workspace or registered checkout changed. Reopen Manager.");
        }
      };
      verify();
      return {
        registry, selected, ready: true, verify,
        workerProfile() {
          verify();
          return active?.store.managerDelegations.profile(id);
        },
        checkActivityHistory() {
          verify();
          return active?.store.activityOperations.replay({ workspaceId: id, limit: 1 }) !== undefined;
        },
      };
    }
  }

  async function desktopEnrollmentPending(): Promise<boolean> {
    const registry = await loadRegistry();
    return registry.enrollmentPending() && !await establishedExistingWorkspace(registry);
  }

  async function discover(path: string, body: unknown, registry: OperationalStore["workspaces"], response: ServerResponse) {
    if (path === discoveryRoute) {
      const { id } = input(selectSchema, body, "Choose a registered workspace.");
      return { repositories: registry.repositoriesFor(id) };
    }
    if (path === `${discoveryRoute}/scan`) {
      const { id, scanId, roots } = input(scanSchema, body, "Choose one to four absolute repository folders.");
      const connection = new AbortController();
      const close = () => connection.abort();
      response.once("close", close);
      try { return await discovery.scan(registry, id, scanId, roots, connection.signal); }
      finally { response.off("close", close); }
    }
    if (path === `${discoveryRoute}/cancel`) {
      const { id, scanId } = input(draftSchema, body, "Choose the repository scan to cancel.");
      discovery.cancel(id, scanId);
      return { cancelled: true };
    }
    const { id, scanId, entries } = input(registrationSchema, body,
      "Choose up to 24 checkouts and give each repository a short alias using letters, numbers, spaces, dots, underscores or hyphens.");
    return discovery.register(registry, id, scanId, entries);
  }

  async function view(registry: OperationalStore["workspaces"]) {
    const { records, selected } = registry.snapshot();
    return {
      defaultRoot: join(homedir(), "workspace"),
      workspaces: records.map(({ id, name, kind }) => ({ id, name, kind })),
      selected: selected && { ...selected, locations: locations(selected.root).folders,
        rootStatus: await rootReady(selected.root) ? "ready" : "unavailable" },
    };
  }

  async function relocate(path: string, body: unknown, registry: OperationalStore["workspaces"]) {
    if (path === relocationRoute) {
      const { id } = input(selectSchema, body, "Choose a registered workspace.");
      return { plans: registry.relocations.list(id), repositories: registry.repositoriesFor(id) };
    }
    if (path === `${relocationRoute}/plan`) {
      const { id, repositoryId, checkoutId } = input(relocationRequest, body, "Choose a registered checkout.");
      return proposeRelocation(registry, id, repositoryId, checkoutId);
    }
    if (path === `${relocationRoute}/decision`) {
      const { id, planId, digest, choice } = input(relocationDecision, body, "Review and choose the exact relocation plan.");
      return decideRelocation(registry, id, planId, digest, choice);
    }
    const { id, planId, digest, choice } = input(relocationRecovery, body, "Choose how to recover this exact relocation.");
    return recoverRelocation(registry, id, planId, digest, choice);
  }

  async function storage(request: IncomingMessage, response: ServerResponse) {
    const registry = await loadRegistry();
    if (request.method === "GET") {
      const current = registry.snapshot().selected;
      if (!current) throw new WorkspaceRequestError(409, "Select a registered workspace before checking storage.");
      send(response, 200, registry.storage.inspect(current.id));
      return;
    }
    if (request.method !== "POST") {
      response.setHeader("Allow", "GET, POST");
      throw new WorkspaceRequestError(405, "Read or advance a workspace storage observation.");
    }
    const { workspaceId, refresh } = input(storageInput, await readOperatorJson(request), "Select a registered workspace.");
    if (!active || storageActive.has(workspaceId)) {
      throw new WorkspaceRequestError(409, "Wait for the current workspace storage observation to finish.");
    }
    const { store, database } = active;
    storageActive.add(workspaceId);
    try {
      const report = await observeWorkspaceStorage(registry.storage, database, workspaceId,
        () => store.workerWorktrees.list().map(({ record }) => record), loadRegistry, refresh);
      send(response, 200, report);
    } finally { storageActive.delete(workspaceId); }
  }

  async function storageReview(request: IncomingMessage, response: ServerResponse) {
    const registry = await loadRegistry();
    const selected = registry.snapshot().selected;
    if (!selected || !active) throw new WorkspaceRequestError(409, "Select a registered workspace before reviewing storage.");
    const { store, database } = active;
    const reviews = store.workspaceStorageReviews;
    if (request.method === "GET") {
      reviews.recoverInterrupted(selected.id);
      send(response, 200, { workspaceId: selected.id, receipts: reviews.recent(selected.id) });
      return;
    }
    if (request.method !== "POST") {
      response.setHeader("Allow", "GET, POST");
      throw new WorkspaceRequestError(405, "Read or decide an exact storage observation review.");
    }
    const decision = input(storageDecision, await readOperatorJson(request), "Review and decide the exact storage observation.");
    const { workspaceId, receiptId } = decision;
    if (workspaceId !== selected.id || storageActive.has(workspaceId)) {
      throw new WorkspaceRequestError(409, "This storage observation is outside the available workspace.");
    }
    storageActive.add(workspaceId);
    try {
      const requestedBy = reviews.pendingManager(decision);
      const fence = managerReviewFence(resolve(configuredAuthority), database, digest!, proveShared);
      const current = requestedBy && await fence.prepare(requestedBy, workspaceId, "storage");
      const verify = (manager: NonNullable<typeof requestedBy>) => requestedBy?.principalId === manager.principalId &&
        requestedBy.grantDigest === manager.grantDigest && current?.() === true;
      const review = reviews.decide(decision, verify);
      if (!review) throw new WorkspaceRequestError(409, "This storage observation review has already changed.");
      if (review.state !== "observing") {
        send(response, 200, { workspaceId, receipts: [review] });
        return;
      }
      try {
        if (!reviews.stillApproved(workspaceId, receiptId, verify, true)) throw new WorkspaceObservationChanged();
        const report = await observeWorkspaceStorage(registry.storage, database, workspaceId,
          () => store.workerWorktrees.list().map(({ record }) => record), async () => {
            await loadRegistry();
            if (!reviews.stillApproved(workspaceId, receiptId, verify)) throw new WorkspaceObservationChanged();
          }, true, { requireAdvance: true });
        if (!reviews.stillApproved(workspaceId, receiptId, verify)) throw new WorkspaceObservationChanged();
        const result = report.current && reviews.complete(workspaceId, receiptId, report.current);
        if (!result) throw new Error("The bounded report did not produce an observation.");
        send(response, 200, { workspaceId, receipts: [result] });
      } catch (error) {
        const interrupted = reviews.interrupt(workspaceId, receiptId, error instanceof WorkspaceObservationChanged);
        if (!interrupted) throw new WorkspaceRequestError(409, "The storage observation could not be verified.");
        send(response, 200, { workspaceId, receipts: [interrupted] });
      }
    } finally { storageActive.delete(workspaceId); }
  }
  async function serve(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const path = request.url ?? "";
    if (!paths.has(path)) return false;
    const denied = operator(request);
    if (denied) {
      send(response, denied.status, { error: denied.error });
      return true;
    }
    try {
      if (path === storageRoute) {
        await storage(request, response);
        return true;
      }
      if (path === storageReviewRoute) {
        await storageReview(request, response);
        return true;
      }
      const method = path === route ? "GET" : "POST";
      if (request.method !== method) {
        response.setHeader("Allow", method);
        throw new WorkspaceRequestError(405, "This workspace route does not support that method.");
      }
      const registry = await loadRegistry();
      if (method === "POST") {
        const expandedBody = path === `${discoveryRoute}/scan` || path === `${discoveryRoute}/register`;
        const body = await readOperatorJson(request, expandedBody ? 16 * 1024 : undefined);
        if (path.startsWith(discoveryRoute)) {
          const result = await discover(path, body, registry, response);
          if (!response.destroyed) send(response, 200, result);
          return true;
        }
        if (path.startsWith(relocationRoute)) {
          const result = await relocate(path, body, registry);
          if (!response.destroyed) send(response, 200, result);
          return true;
        }
        if (path === `${route}/create`) {
          const requested = input(createWorkspaceSchema, body, "Enter a workspace name and a valid folder.");
          const root = await workspaceRoot(requested.root);
          const registration = { ...requested, root };
          const token = registry.beginPreparation(registration);
          let created = false;
          try {
            created = await prepareRoot(root);
            registry.register(token, {
              ...registration, schemaVersion: contractVersion, id: `workspace_${randomUUID()}`,
              onboarding: { discovery: "waiting", managerInit: "waiting" },
            });
          } catch (error) {
            try {
              registry.releasePreparation(token);
            } catch {
              const kept = created || (error instanceof WorkspaceRequestError && error.emptyFoldersKept);
              throw new WorkspaceRequestError(503, "Praxis could not finish the workspace preparation. Restart and retry."
                + (kept ? " Empty folders created for this attempt were kept." : ""), kept);
            }
            if (!created) throw error;
            const conflict = error instanceof WorkspaceRegistryError;
            throw new WorkspaceRequestError(conflict ? 409 : 503,
              (conflict ? error.message : "The workspace selection could not be saved.")
              + " Empty folders created for this attempt were kept.", true);
          }
        } else if (path === `${route}/select`) {
          registry.select(input(selectSchema, body, "Choose a registered workspace.").id);
        } else {
          const choice = input(choiceSchema, body, "Choose whether to continue workspace onboarding.");
          registry.chooseDiscovery(choice.id, choice.decision);
        }
      }
      send(response, 200, await view(registry));
    } catch (error) {
      if (error instanceof DiscoveryRequestError) send(response, error.status, { error: error.message });
      else if (error instanceof RelocationError) send(response, error.status, { error: error.message });
      else if (error instanceof WorkspaceRelocationConflict) send(response, 409, { error: error.message });
      else if (error instanceof WorkspaceRequestError) send(response, error.status, {
        error: error.message, ...(error.emptyFoldersKept ? { emptyFoldersKept: true } : {}),
      });
      else if (error instanceof WorkspaceRegistryError) send(response, error.code === "not_found" ? 404 : 409, {
        error: error.message, ...(error.code === "busy" ? { busy: true } : {}),
      });
      else if (error instanceof ApprovalError) send(response, 400, { error: error.message });
      else send(response, 503, { error: "The workspace registry is unavailable. Check the local operational store." });
    }
    return true;
  }

  async function observeManagerWorkspace(allowEstablishedExisting: boolean) {
    const registry = await loadRegistry();
    const { selected } = registry.snapshot();
    if (!selected) return;
    const enrollmentPending = registry.enrollmentPending();
    // Existing workspace discovery registers checkouts independently of first-run enrollment.
    const establishedExisting = (workspace: typeof selected) =>
      allowEstablishedExisting && workspace.mode === "existing" && workspace.onboarding.discovery === "ready"
      && registry.repositoriesFor(workspace.id).some(({ checkouts }) => checkouts.length > 0);
    if (enrollmentPending && !establishedExisting(selected)) return;
    const ready = await rootReady(selected.root);
    const identity = ready ? await lstat(selected.root, { bigint: true }) : undefined;
    const verify = () => {
      const current = registry.requireSelected(selected.id);
      if (current.onboarding.discovery !== selected.onboarding.discovery ||
          registry.enrollmentPending() !== enrollmentPending || (enrollmentPending && !establishedExisting(current))) {
        throw new WorkspaceRequestError(409, "The workspace onboarding decisions changed. Reopen Manager.");
      }
      if (identity) {
        const root = lstatSync(current.root, { bigint: true });
        if (!root.isDirectory() || realpathSync(current.root) !== current.root
          || root.dev !== identity.dev || root.ino !== identity.ino || root.birthtimeNs !== identity.birthtimeNs) {
          throw new WorkspaceRequestError(409, "The selected workspace folder changed. Reopen Manager.");
        }
      }
    };
    verify();
    return {
      registry, selected, ready, verify,
      identity,
      workerProfile() {
        verify();
        return active?.store.managerDelegations.profile(selected.id);
      },
      checkActivityHistory() {
        verify();
        return active?.store.activityOperations.replay({ workspaceId: selected.id, limit: 1 }) !== undefined;
      },
    };
  }
  const selectedForManager = () => observeManagerWorkspace(false);
  const resetScope: ReadManagerResetScope = async () => {
    const registry = await loadRegistry();
    const { selected } = registry.snapshot();
    const changed = () => new WorkspaceRequestError(409, "Reopen Manager after checking the selected workspace.");
    if (!selected) {
      return {
        binding: "no-selected-workspace",
        verify() {
          authorityDatabase(readFileSync(configuredAuthority, "utf8"));
          if (registry.snapshot().selected) throw changed();
        },
      };
    }
    const current = await observeManagerWorkspace(true);
    if (current?.selected.id !== selected.id || !current.ready || !current.identity?.ino) throw changed();
    const { identity, verify } = current;
    const binding = createHash("sha256").update([selected.id, identity.dev, identity.ino, identity.birthtimeNs].join("/")).digest("hex");
    const handover = {
      workspaceId: selected.id,
      repositories: Math.min(1_000, registry.repositoriesFor(selected.id).length),
      initialization: current.selected.onboarding.managerInit,
    };
    return {
      binding, handover,
      verify() {
        authorityDatabase(readFileSync(configuredAuthority, "utf8"));
        verify();
        if (registry.requireSelected(selected.id).onboarding.managerInit !== handover.initialization ||
            Math.min(1_000, registry.repositoriesFor(selected.id).length) !== handover.repositories) throw changed();
      },
    };
  };

  return {
    close: () => active?.store.close(), serve,
    desktopEnrollmentPending,
    async desktopSelectedForManager(signal?: AbortSignal) {
      return await this.selectedForManager() ?? establishedExistingWorkspace(await loadRegistry(), signal);
    },
    enrollmentPending: async () => (await loadRegistry()).enrollmentPending(),
    selectedForManager, resetScope,
    prepareHealthObservation(workspaceId: WorkspaceId, verifySelection: () => void) {
      const health = active?.store.workspaces.health;
      if (!health) return;
      const scope = health.scope(workspaceId);
      const capturedAt = Date.now();
      return (checks: readonly SystemHealthCheck[]) => health.record(scope, capturedAt, checks, () => {
        currentAuthority();
        verifySelection();
      });
    },
    async nativeScope() {
      const registry = await loadRegistry();
      const workspaceId = registry.snapshot().selected?.id ?? null;
      if (!active) throw new WorkspaceRequestError(503, "Workspace authority unavailable.");
      return { store: active.store, workspaceId, verify() {
        currentAuthority();
        if ((registry.snapshot().selected?.id ?? null) !== workspaceId)
          throw new WorkspaceRequestError(409, "Check the selected workspace.");
      } };
    },
    async presentationScope() {
      const { handover, binding, verify } = await resetScope();
      if (!handover || !active) return;
      verify();
      return { workspaceId: workspaceIdSchema.parse(handover.workspaceId), binding, verify, store: active.store, currentAuthority };
    },
  };
}
