import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import { isAbsolute, join, parse, resolve } from "node:path";
import { ApprovalError } from "@praxis/approvals";
import { localOperatorGuard, readOperatorJson } from "@praxis/approvals/http";
import { contractVersion, createWorkspaceSchema, workspaceIdSchema } from "@praxis/contracts";
import { mcpAuthoritySchema } from "@praxis/mcp";
import { OperationalStore, WorkspaceRegistryError } from "@praxis/state";
import { z } from "zod";

const route = "/api/workspaces";
const paths = new Set([route, `${route}/create`, `${route}/select`, `${route}/onboarding`]);
const selectSchema = z.strictObject({ id: workspaceIdSchema });
const choiceSchema = selectSchema.extend({ decision: z.enum(["defer", "resume"]) });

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

export function workspaceRoutesFromEnv() {
  const { PRAXIS_OPERATOR_TOKEN_DIGEST: digest, PRAXIS_MCP_CONFIG_FILE: authorityFile } = process.env;
  if (!digest || !authorityFile) return;
  const operator = localOperatorGuard(digest);
  const loadAuthority = async () => mcpAuthoritySchema.parse(JSON.parse(await readFile(authorityFile, "utf8")));
  let active: { database: string; store: OperationalStore } | undefined;

  async function view(registry: OperationalStore["workspaces"]) {
    const { records, selected } = registry.snapshot();
    return {
      defaultRoot: join(homedir(), "workspace"),
      workspaces: records.map(({ id, name, kind }) => ({ id, name, kind })),
      selected: selected && { ...selected, locations: locations(selected.root).folders,
        rootStatus: await rootReady(selected.root) ? "ready" : "unavailable" },
    };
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
      const current = await loadAuthority();
      const database = resolve(current.database);
      if ((active && active.database !== database) || current.grants.some(({ tokenDigest }) => tokenDigest === digest)) {
        throw new WorkspaceRequestError(503, "The workspace authority is unavailable.");
      }
      const method = path === route ? "GET" : "POST";
      if (request.method !== method) {
        response.setHeader("Allow", method);
        throw new WorkspaceRequestError(405, "This workspace route does not support that method.");
      }
      active ??= { database, store: new OperationalStore(database) };
      const registry = active.store.workspaces;
      if (method === "POST") {
        const body = await readOperatorJson(request);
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
      if (error instanceof WorkspaceRequestError) send(response, error.status, {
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

  return { close: () => active?.store.close(), serve };
}
