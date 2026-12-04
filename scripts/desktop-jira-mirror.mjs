import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, rename, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { connectJira } from "./desktop-jira-codex.mjs";

const exec = promisify(execFile);
const digest = (value) => createHash("sha256").update(value).digest("hex");
export function direction(base, jira, local) {
  if (jira === local) return "same";
  if (jira === base) return "local";
  if (local === base) return "jira";
  return "conflict";
}
export function destination(title, projects, fallback) {
  const match = /^(\w+):\s*(.+)$/s.exec(title);
  return match && projects.includes(match[1])
    ? { project: match[1], title: match[2] }
    : { project: fallback, title };
}
function category(name) {
  const s = name.toLowerCase();
  if (["done", "closed", "resolved"].includes(s)) return "done";
  if (["blocked", "on hold"].includes(s)) return "blocked";
  if (["review", "in review"].includes(s)) return "review";
  if (["in progress", "running"].includes(s)) return "running";
  if (
    [
      "to do",
      "todo",
      "ready",
      "triage",
      "backlog",
      "open",
      "scheduled",
    ].includes(s)
  )
    return "todo";
  return s;
}
const preparedStatus = new Map([
  ["ready", "In Progress"], ["running", "In Progress"], ["blocked", "On Hold"],
]);
const preparedReviewStates = new Set(["review", "done", "archived"]);

function verifyPreparedLinks(links, projects) {
  if (!Array.isArray(links) || links.length > 100 || links.some((link) =>
    !link || !projects.includes(link.project) || !/^[1-9][0-9]{0,20}$/.test(link.issueId) || typeof link.issueId !== "string" ||
    !/^t_[a-f0-9]{8,64}$/.test(link.taskId) || !/^worker_[a-f0-9]{64}$/.test(link.worktreeId) ||
    (link.replacesTaskId !== undefined && (typeof link.replacesTaskId !== "string" ||
      !/^t_[a-f0-9]{8,64}$/.test(link.replacesTaskId) || link.replacesTaskId === link.taskId)) ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(link.assignee) ||
    typeof link.checkout !== "string" || !isAbsolute(link.checkout) ||
    !["To Do", "In Progress", "On Hold", "In Review"].includes(link.initialStatus)) ||
    new Set(links.map((link) => link.issueId)).size !== links.length ||
    new Set(links.map((link) => link.taskId)).size !== links.length) {
    throw Error("Invalid prepared Jira status links.");
  }
}

async function reconcilePreparedStatuses(links, { jira, cloudId, observePrepared, read, get, put, requireEnabled }) {
  let matched = 0;
  const notices = [];
  for (const link of links) {
    const { issueId, project, taskId, worktreeId, checkout, assignee, initialStatus, replacesTaskId } = link;
    let issueKey;
    try {
      const readIssue = async () => {
        const result = await jira.call("getJiraIssue", { cloudId, issueIdOrKey: issueId, fields: ["status"], view: "full" });
        const issue = result.issue ?? result.issues?.nodes?.[0] ?? result.issues?.[0] ?? result;
        if (issue.id !== issueId || !new RegExp("^" + project + "-[1-9][0-9]*$").test(issue.key) || !issue.fields?.status?.name) {
          throw Error("The Jira issue identity could not be verified.");
        }
        issueKey = issue.key;
        return issue.fields.status.name;
      };
      const nativeStatus = async () => {
        const row = await observePrepared({ key: worktreeId, path: checkout, assignee, taskId });
        if (row?.taskId !== taskId) {
          throw Error("The prepared Hermes task identity could not be verified.");
        }
        if (preparedReviewStates.has(row.status)) return null;
        const target = (row.status === "triage" || row.status === "todo") && row.runId && row.outcome === "failed"
          ? "On Hold" : preparedStatus.get(row.status);
        if (!target) throw Error("The prepared Hermes task status is unavailable.");
        return target;
      };
      const identity = { taskId, worktreeId, checkout, assignee, confirmed: initialStatus };
      const prior = get("prepared-status", issueId);
      let state = prior ?? identity;
      const nativeBinding = get("prepared-native", taskId);
      if (nativeBinding && nativeBinding !== issueId) throw Error("The approved Jira and Hermes association changed.");
      const save = (next) => put("prepared-status", issueId, next);
      const [current, target] = await Promise.all([readIssue(), nativeStatus()]);
      if (state.taskId !== taskId || state.worktreeId !== worktreeId || state.checkout !== checkout || state.assignee !== assignee) {
        if (state.taskId !== replacesTaskId || state.pending || nativeBinding || current !== initialStatus || current !== state.confirmed) {
          throw Error("The approved Jira and Hermes association changed.");
        }
        const previous = await observePrepared({ key: state.worktreeId, path: state.checkout, assignee: state.assignee, taskId: state.taskId });
        const terminal = (previous?.outcome === "completed" && ["done", "archived"].includes(previous.status)) ||
          (previous?.status === "blocked" && previous.outcome === "failed" && previous.runId);
        if (previous?.taskId !== state.taskId || previous.workerSettled !== true || !terminal) {
          throw Error("The previous prepared task has not settled.");
        }
        await requireEnabled();
        state = { ...identity, replacesTaskId };
        save(state);
      } else if (!prior && replacesTaskId) throw Error("The previous prepared association is missing.");
      put("prepared-native", taskId, issueId);
      if (state.pending) {
        if (current !== state.pending) throw Error("The previous Jira transition is still unconfirmed.");
        state.confirmed = current;
        delete state.pending;
        save(state);
      }
      if (target === null) {
        save({ ...state, confirmed: current });
        if (!["In Review", "Done"].includes(current)) {
          notices.push(issueKey + " · Post a GitHub pull request before moving to In Review.");
        }
        matched++;
        continue;
      }
      if (current === target) {
        save({ ...state, confirmed: current });
        matched++;
        continue;
      }
      if (current === "Done" || current !== state.confirmed) throw Error("Jira status changed independently and needs review.");
      const transitions = await read("listJiraIssueTransitions", { issueIdOrKey: issueId });
      const options = transitions.transitions?.filter((item) => item.isAvailable !== false && item.to?.name === target);
      if (options?.length !== 1) throw Error("The target Jira transition needs review.");
      if (await readIssue() !== current || await nativeStatus() !== target) throw Error("Status changed during reconciliation.");
      await requireEnabled();
      save({ ...state, pending: target });
      try {
        await jira.call("transitionJiraIssue", { cloudId, issueIdOrKey: issueId, transitionId: options[0].id });
        if (await readIssue() !== target) throw Error("missing readback");
      } catch {
        throw Error("Jira transition needs confirmation by readback.");
      }
      save({ ...state, confirmed: target });
      matched++;
    } catch (error) {
      const detail = error instanceof SyntaxError ? "A provider response could not be decoded." : error.message;
      notices.push((issueKey ?? project + " issue " + issueId) + " · " + detail);
    }
  }
  return { matched, issues: links.length, notices };
}

async function cycle(config, db, adapters, prepared) {
  const projects = Object.keys(config.boards);
  if (
    !projects.includes(config.defaultProject) ||
    !projects.every(
      (k) => /^[A-Z][A-Z0-9_]*$/.test(k) && Number.isInteger(config.boards[k]),
    )
  )
    throw Error("Invalid board configuration.");
  if (prepared) verifyPreparedLinks(prepared.links, projects);
  const home = process.env.PRAXIS_KANBAN_HERMES_HOME,
    binary = process.env.PRAXIS_KANBAN_HERMES_BIN;
  if (!home || !binary) throw Error("Waiting for the managed Hermes board.");
  const board = config.hermesBoard ?? "default";
  if (board !== (process.env.PRAXIS_KANBAN_BOARD || "default")) throw Error("The selected Hermes board changed.");
  const scope = digest(JSON.stringify([config.cloudId, home, board]));
  const prefix = "praxis-" + scope.slice(0, 12) + "-";
  const dbKey = (type, id) => scope + ":" + type + ":" + id;
  const get = (type, id) =>
    JSON.parse(
      db.prepare("SELECT value FROM sync WHERE id=?").get(dbKey(type, id))
        ?.value ?? "null",
    );
  const put = (type, id, value) =>
    db
      .prepare("INSERT OR REPLACE INTO sync VALUES (?,?)")
      .run(dbKey(type, id), JSON.stringify(value));
  const env = {};
  for (const name of [
    "PATH",
    "SystemRoot",
    "HOME",
    "APPDATA",
    "LOCALAPPDATA",
    "USERPROFILE",
    "TEMP",
    "TMP",
    "HERMES_RUNTIME_DIR",
  ])
    if (process.env[name]) env[name] = process.env[name];
  env.HERMES_KANBAN_HOME = home;
  env.HERMES_HOME = process.env.PRAXIS_KANBAN_HERMES_RUNTIME_HOME || home;
  env.HERMES_DISABLE_LAZY_INSTALLS = "1";
  if (process.env.PRAXIS_KANBAN_HERMES_RELEASE_ROOT)
    env.HERMES_INSTALL_ROOT = process.env.PRAXIS_KANBAN_HERMES_RELEASE_ROOT;
  async function runHermes(args, body) {
    if (!prepared && process.env.PRAXIS_JIRA_MIRROR_ENABLED === "false")
      throw Error("Mirror paused.");
    const run = exec(
      binary,
      ["-p", "default", "kanban", "--board", board, ...args],
      { env, windowsHide: true, timeout: 15000, maxBuffer: 8 * 1024 * 1024 },
    );
    run.child.stdin.on("error", () => {});
    run.child.stdin.end(body);
    try {
      return (await run).stdout.trim();
    } catch {
      throw Error("Hermes rejected " + args[0] + ".");
    }
  }
  const hermes = adapters.hermes ?? runHermes;
  const jira = await (adapters.jira ?? connectJira)(config.codex);
  const notices = [];
  let matched = 0;
  try {
    if (!await verifyJiraSite(jira, config)) throw Error("Codex has no access to the selected site.");
    const read = (name, inputs) =>
      jira.call("executeRead", { name, cloudId: config.cloudId, inputs });
    if (prepared) {
      let observePrepared = adapters.observePrepared;
      if (!observePrepared) {
        const { HermesKanban } = await import("@praxis/kanban");
        const native = new HermesKanban({ executable: binary, home, board });
        observePrepared = (scope) => native.observePreparedWorktree(scope);
      }
      return await reconcilePreparedStatuses(prepared.links, {
        jira, cloudId: config.cloudId, observePrepared, read, get, put, requireEnabled: prepared.requireEnabled,
      });
    }
    const call = (tool, args) => {
      if (process.env.PRAXIS_JIRA_MIRROR_ENABLED === "false")
        throw Error("Mirror paused.");
      return jira.call(tool, { cloudId: config.cloudId, ...args });
    };
    const list = JSON.parse(await hermes(["list", "--archived", "--json"]));
    if (!Array.isArray(list)) throw Error("Unexpected native board response.");
    const cards = new Map(list.map((row) => [row.id, row]));
    const all = new Map();
    for (const project of projects) {
      let nextPageToken;
      const seen = new Set();
      do {
        const page = await read("getJiraBoardIssueData", {
          boardId: config.boards[project],
          dataset: "all",
          jql: "project = " + project,
          maxResults: 100,
          fields: ["summary", "status"],
          ...(nextPageToken ? { nextPageToken } : {}),
        });
        if (!Array.isArray(page.issues))
          throw Error("Unexpected Jira board response.");
        for (const issue of page.issues) {
          if (!issue.key.startsWith(project + "-"))
            throw Error("Jira board project mismatch.");
          all.set(issue.id, issue.key);
        }
        nextPageToken = page.nextPageToken;
        if (
          (!nextPageToken && page.isLast === false) ||
          (nextPageToken && seen.has(nextPageToken))
        )
          throw Error("Incomplete Jira pagination.");
        seen.add(nextPageToken);
      } while (nextPageToken);
    }
    const used = new Set();
    for (const [id, key] of all) {
      try {
        const full = await call("getJiraIssue", {
          issueIdOrKey: key,
          fields: ["summary", "description", "status", "labels"],
          view: "full",
          responseContentFormat: "markdown",
        });
        const issue = full.issues?.nodes?.[0] ?? full.issues?.[0];
        if (!issue || issue.id !== id || issue.key !== key)
          throw Error("Issue identity mismatch.");
        const f = issue.fields,
          desc = f.description ?? "";
        if (typeof desc !== "string" || !f.summary || !f.status?.name)
          throw Error("Unsupported issue fields.");
        const remote = {
          title: f.summary,
          body: desc,
          status: category(f.status.name),
        };
        let link = get("issue", id);
        if (!link) {
          const marker = (f.labels ?? []).find((l) => l.startsWith(prefix));
          let row = marker && cards.get(marker.slice(prefix.length));
          if (row && get("pending", row.id) !== true)
            throw Error("Unrecognized issue link.");
          if (!row) {
            const args = [
              "create",
              "--json",
              "--idempotency-key",
              "jira:" + config.cloudId + ":" + id,
              "--body-file",
              "-",
            ];
            if (["running", "blocked"].includes(remote.status))
              args.push("--initial-status", remote.status);
            row = JSON.parse(
              await hermes(
                [...args, "--", "[" + key + "] " + remote.title],
                remote.body,
              ),
            );
          }
          link = {
            task: row.id,
            base: {
              ...remote,
              status: marker ? remote.status : category(row.status),
            },
          };
          put("issue", id, link);
          put("linked", row.id, id);
        }
        used.add(link.task);
        const info = JSON.parse(await hermes(["show", link.task, "--json"]));
        const row = info.task ?? info;
        if (row.id !== link.task || row.status === "archived")
          throw Error("Native task archived or unavailable.");
        const display = "[" + key + "] ";
        const local = {
          title: row.title.startsWith(display)
            ? row.title.slice(display.length)
            : destination(row.title, projects, config.defaultProject).title,
          body: row.body ?? "",
          status: category(row.status),
        };
        for (const field of ["title", "body", "status"]) {
          const side = direction(link.base[field], remote[field], local[field]);
          if (side === "conflict") {
            notices.push(key + " concurrent " + field + " edits");
            continue;
          }
          if (side === "jira") {
            if (field === "status") {
              const action = {
                done: [
                  "complete",
                  link.task,
                  "--summary",
                  "Jira " + key + " is marked " + f.status.name + ".",
                ],
                blocked: ["block", link.task, "On hold in Jira"],
                review: ["request-review", link.task],
                todo:
                  row.status === "blocked"
                    ? ["unblock", link.task]
                    : row.status === "triage"
                      ? ["promote", link.task]
                      : row.status === "review"
                        ? ["reopen-review", link.task]
                        : null,
              }[remote.status];
              if (!action) {
                notices.push(key + " native transition needs review");
                continue;
              }
              await hermes(action);
            } else
              await hermes([
                "edit",
                link.task,
                "--" + field,
                field === "title" ? display + remote.title : remote.body,
              ]);
          } else if (side === "local") {
            if (field === "status") {
              const transitions = await read("listJiraIssueTransitions", {
                issueIdOrKey: key,
              });
              const options = transitions.transitions.filter(
                (t) =>
                  t.isAvailable !== false &&
                  category(t.to?.name ?? "") === local.status,
              );
              if (options.length !== 1) {
                notices.push(key + " Jira transition needs review");
                continue;
              }
              await call("transitionJiraIssue", {
                issueIdOrKey: key,
                transitionId: options[0].id,
              });
            } else {
              if (
                field === "body" &&
                /<\/?(?:html|div|table|ac:|p[ >])/i.test(remote.body)
              ) {
                notices.push(key + " rich description needs review");
                continue;
              }
              await call("editJiraIssue", {
                issueIdOrKey: key,
                fields:
                  field === "title"
                    ? { summary: local.title }
                    : { description: local.body },
                contentFormat: "markdown",
              });
            }
          }
          link.base[field] = side === "jira" ? remote[field] : local[field];
          put("issue", id, link);
        }
        if (!row.title.startsWith(display) && local.title === link.base.title)
          await hermes([
            "edit",
            link.task,
            "--title",
            display + link.base.title,
          ]);
        matched++;
      } catch (e) {
        notices.push(key + " " + e.message);
      }
    }
    for (const card of cards.values()) {
      if (
        used.has(card.id) ||
        get("linked", card.id) ||
        card.status === "archived" ||
        /^\[[A-Z][A-Z0-9_]*-\d+\]/.test(card.title)
      )
        continue;
      if (get("pending", card.id)) {
        notices.push(card.id + " pending Jira creation confirmation");
        continue;
      }
      const { project, title } = destination(
        card.title,
        projects,
        config.defaultProject,
      );
      const info = JSON.parse(await hermes(["show", card.id, "--json"]));
      const row = info.task ?? info;
      put("pending", card.id, true);
      try {
        const result = await call("createJiraIssue", {
          projectKey: project,
          summary: title,
          issueType: "Task",
          description: row.body ?? "",
          contentFormat: "markdown",
          labels: [prefix + card.id],
        });
        const made = result.issues?.nodes?.[0] ?? result.issue ?? result;
        if (made.id && made.key?.startsWith(project + "-")) {
          put("issue", String(made.id), {
            task: card.id,
            base: { title, body: row.body ?? "", status: "todo" },
          });
          put("linked", card.id, String(made.id));
        }
      } catch {
        notices.push(card.id + " Jira creation needs confirmation");
      }
    }
    return { matched, issues: all.size, notices };
  } finally {
    jira.close();
  }
}
export async function syncJira(root, adapters = {}) {
  const configPath = join(root, "jira-mirror.json");
  const siteSource = await readFile(configPath, "utf8");
  const config = JSON.parse(siteSource);
  const preparedPath = join(root, "jira-prepared-status.json");
  const source = await readFile(preparedPath, "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const prepared = source === null ? null : JSON.parse(source);
  if (source !== null && (typeof prepared?.enabled !== "boolean" ||
    prepared.site !== config.site || prepared.cloudId !== config.cloudId)) throw Error("Invalid prepared Jira status configuration.");
  process.env.PRAXIS_JIRA_MIRROR_ENABLED = String(!prepared && config.enabled === true);
  if ((prepared ?? config).enabled !== true) {
    process.env.PRAXIS_JIRA_MIRROR_STATUS = prepared ? "Prepared Jira status sync paused." : "Kanban mirror paused.";
    return;
  }
  // A separate SQLite write lock spans both providers. Receipts commit independently of that lock.
  const gate = new DatabaseSync(join(root, "jira-mirror-lease.sqlite"));
  let db;
  try {
    gate.exec("BEGIN IMMEDIATE");
    db = new DatabaseSync(join(root, "jira-mirror.sqlite"));
    db.exec(
      "CREATE TABLE IF NOT EXISTS sync (id TEXT PRIMARY KEY, value TEXT NOT NULL)",
    );
    const result = await cycle(config, db, adapters, prepared && {
      links: prepared.links,
      async requireEnabled() {
        if (await readFile(preparedPath, "utf8") !== source || await readFile(configPath, "utf8") !== siteSource) {
          throw Error("Prepared Jira status authorization changed.");
        }
      },
    });
    process.env.PRAXIS_JIRA_MIRROR_STATUS =
      (prepared ? "Prepared Jira status · " : "Kanban mirror · ") +
      Object.keys(config.boards).join(", ") +
      " · " +
      result.matched +
      " of " +
      result.issues +
      " linked · " +
      new Date().toLocaleTimeString() +
      (result.notices.length
        ? " · " + result.notices.length + " items need review"
        : "");
    const status = join(root, "jira-mirror-status.json");
    await writeFile(
      status + ".tmp",
      JSON.stringify({ ...result, checkedAt: new Date().toISOString() }),
    );
    await rename(status + ".tmp", status);
    return result;
  } finally {
    db?.close();
    gate.close();
  }
}
export function startJiraMirror(root, changes) {
  let busy = false,
    pending = false,
    timer;
  async function run() {
    clearTimeout(timer);
    if (busy) {
      pending = true;
      return;
    }
    busy = true;
    pending = false;
    try {
      await syncJira(root);
    } catch (e) {
      if (e.code !== "ENOENT" && e.errcode !== 5)
        process.env.PRAXIS_JIRA_MIRROR_STATUS =
          "Kanban mirror could not reach the configured Jira or Hermes connection. Retrying in one minute.";
    }
    busy = false;
    timer = setTimeout(run, pending ? 0 : 60000).unref();
  }
  changes?.on("change", run);
  void run();
}

async function verifyJiraSite(jira, { cloudId, site }) {
  const available = await jira.call("getAccessibleAtlassianResources", {});
  const resources = available.resources ?? available;
  return Array.isArray(resources) && resources.some((resource) =>
    resource.cloudId === cloudId && URL.parse(resource.url)?.origin === "https://" + site);
}

const issueIdentity = /^[1-9][0-9]{0,20}$/;
const cardIdentity = /^t_[0-9a-f]{8,64}$/;
const admissionStatuses = new Set(["To Do", "Ready"]);
const reconciliationLimit = 100;
const decisionMessages = {
  eligible_for_approval: "Jira and the canonical Hermes card were verified. Normal operator approval is required.",
  missing_binding: "No exact Jira-to-Hermes binding was found.",
  ambiguous_binding: "Competing Jira issues or Hermes cards share this binding.",
  historical_binding: "A verified prepared replacement superseded this Hermes card.",
  wrong_issue_identity: "Jira returned a different immutable issue ID.",
  jira_site_unverified: "The Jira connection could not verify the configured cloud and site.",
  jira_unavailable: "The exact Jira issue could not be read.",
  jira_unverified: "Jira did not return verifiable status and revision evidence.",
  jira_stale: "Jira returned a revision older than the last verified observation.",
  jira_changed: "The Jira revision or status changed. Review the current issue again.",
  jira_done: "Jira marks this issue Done.",
  jira_on_hold: "Jira marks this issue On Hold.",
  jira_unmapped: "This Jira status is outside the admission allowlist.",
  card_unverified: "The canonical Hermes card or its board could not be verified.",
  card_not_ready: "The canonical Hermes card is not Ready.",
  reconciliation_unavailable: "The local reconciliation inputs or cursor are unavailable.",
};

function decision(cardId, reason, evidence = {}) {
  return { cardId, reason, message: decisionMessages[reason], eligibleForApproval: reason === "eligible_for_approval", ...evidence };
}

async function optionalRead(path, read) {
  try { return await read(path); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

async function verifyManagedOperationalDatabase(root, env) {
  const managed = resolve(root, "operations.sqlite");
  if (env.PRAXIS_KANBAN_DATABASE && resolve(env.PRAXIS_KANBAN_DATABASE) !== managed) {
    throw Error("The selected Kanban database is outside the managed state directory.");
  }
  if (env.PRAXIS_MCP_CONFIG_FILE) {
    const { database } = JSON.parse(await readFile(env.PRAXIS_MCP_CONFIG_FILE, "utf8"));
    if (typeof database !== "string" || !isAbsolute(database) || resolve(database) !== managed) {
      throw Error("The selected operational authority is outside the managed state directory.");
    }
  }
}

async function reconciliationInputs(root, env) {
  const configPath = join(root, "jira-mirror.json");
  const linksPath = join(root, "jira-prepared-status.json");
  const readText = (path) => readFile(path, "utf8");
  await verifyManagedOperationalDatabase(root, env);
  const [configSource, linksSource] = await Promise.all([readText(configPath), optionalRead(linksPath, readText)]);
  const config = JSON.parse(configSource);
  const links = linksSource === null ? null : JSON.parse(linksSource);
  const { cloudId, site } = config;
  const board = config.hermesBoard ?? "default";
  const home = env.PRAXIS_KANBAN_HERMES_HOME;
  if (typeof cloudId !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(cloudId) ||
      typeof site !== "string" || !/^[a-z0-9-]+\.atlassian\.net$/.test(site) ||
      typeof board !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(board) ||
      board !== (env.PRAXIS_KANBAN_BOARD || "default") || !home || !isAbsolute(home) ||
      (linksSource !== null && (links?.cloudId !== cloudId || links.site !== site ||
        !Array.isArray(links.links) || links.links.length > reconciliationLimit ||
        links.links.some((link) => typeof link?.issueId !== "string" || !issueIdentity.test(link.issueId) ||
          typeof link.taskId !== "string" || !cardIdentity.test(link.taskId))))) {
    throw Error("Invalid reconciliation inputs.");
  }
  return {
    config, scope: { cloudId, site, board }, home, boardIdentity: digest(JSON.stringify([resolve(home), board])),
    links: links?.links ?? [],
    async unchanged() {
      return configSource === await readText(configPath) && linksSource === await optionalRead(linksPath, readText);
    },
    async sameJiraConnection() {
      const current = JSON.parse(await readText(configPath));
      return current.cloudId === cloudId && current.site === site && current.codex === config.codex;
    },
    verifyOperationalDatabase: () => verifyManagedOperationalDatabase(root, env),
  };
}

async function readMirrorBindings(root, partition) {
  const path = join(root, "jira-mirror.sqlite");
  if (!(await optionalRead(path, stat))) return [];
  const mirror = new DatabaseSync(path, { readOnly: true, timeout: 500 });
  try {
    const query = mirror.prepare("SELECT id, value FROM sync WHERE id >= ? AND id < ? ORDER BY id LIMIT 10001");
    return ["issue", "linked", "prepared-status", "prepared-native"].flatMap((direction) => {
      const prefix = partition + ":" + direction;
      const records = query.all(prefix + ":", prefix + ";");
      if (records.length > 10_000) throw Error("Incomplete mirror bindings.");
      return records.map(({ id, value }) => ({ direction, key: id.slice(prefix.length + 1), value: JSON.parse(value) }));
    });
  } finally { mirror.close(); }
}

async function readIntakeBindings(root, boardIdentity, site) {
  const path = join(root, "operations.sqlite");
  if (!(await optionalRead(path, stat))) return [];
  const db = new DatabaseSync(path, { readOnly: true, timeout: 500 });
  try {
    const feature = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='ticket_intakes' AND type='table'").get();
    if (!feature) return [];
    const intakes = db.prepare(`SELECT id, source, native_id, confirmed FROM ticket_intakes
      WHERE board=? AND json_extract(source,'$.provider')='jira' AND json_extract(source,'$.site')=?
      ORDER BY id LIMIT 10001`).all(boardIdentity, site);
    if (intakes.length > 10_000) throw Error("Incomplete Jira intake bindings.");
    return intakes;
  } finally { db.close(); }
}

async function observeCardBindings(root, { scope: { board, cloudId, site }, home, boardIdentity, links }) {
  const boardPath = board === "default" ? join(home, "kanban.db") : join(home, "kanban", "boards", board, "kanban.db");
  const native = new DatabaseSync(boardPath, { readOnly: true, timeout: 500 });
  let rows;
  try {
    // Hermes 0.23.5 recomputes readiness when running its CLI list command. Read the native store without invoking it.
    rows = native.prepare("SELECT id, status, idempotency_key FROM tasks ORDER BY id LIMIT 10001").all();
    if (rows.length > 10_000 || rows.some(({ id, status, idempotency_key: key }) =>
      !cardIdentity.test(id) || typeof status !== "string" || (key !== null && typeof key !== "string"))) {
      throw Error("Incomplete native board snapshot.");
    }
  } finally { native.close(); }
  const cards = new Map(rows.map((row) => [row.id, row.status]));
  const issuesByCard = new Map();
  const cardsByIssue = new Map();
  const historical = new Set();
  const unverified = new Set();
  function bind(issueId, cardId) {
    if (typeof issueId !== "string" || !issueIdentity.test(issueId) || typeof cardId !== "string" || !cardIdentity.test(cardId)) {
      throw Error("Invalid exact card binding.");
    }
    if (!issuesByCard.has(cardId)) issuesByCard.set(cardId, new Set());
    if (!cardsByIssue.has(issueId)) cardsByIssue.set(issueId, new Set());
    issuesByCard.get(cardId).add(issueId);
    cardsByIssue.get(issueId).add(cardId);
  }
  const prefix = "jira:" + cloudId + ":";
  const nativeIntakes = new Map();
  for (const { id, idempotency_key: key } of rows) {
    if (key?.startsWith(prefix)) bind(key.slice(prefix.length), id);
    if (key?.startsWith("intake_")) {
      if (!nativeIntakes.has(key)) nativeIntakes.set(key, []);
      nativeIntakes.get(key).push(id);
    }
  }
  const partition = digest(JSON.stringify([cloudId, home, board]));
  const [mirror, intakes] = await Promise.all([
    readMirrorBindings(root, partition), readIntakeBindings(root, boardIdentity, site),
  ]);
  const prepared = new Map();
  for (const { direction, key, value } of mirror) {
    if (direction === "issue") bind(key, value.task);
    if (direction === "linked") bind(value, key);
    if (direction === "prepared-status") {
      bind(key, value.taskId);
      if (value.replacesTaskId !== undefined && (!cardIdentity.test(value.replacesTaskId) || value.replacesTaskId === value.taskId)) {
        throw Error("Invalid prepared replacement receipt.");
      }
      prepared.set(key, value);
    }
  }
  for (const { issueId, taskId } of links) bind(issueId, taskId);
  for (const { id, source, native_id, confirmed } of intakes) {
    const { issueId } = JSON.parse(source);
    const matches = nativeIntakes.get(id) ?? [];
    const recorded = new Set(matches);
    if (native_id !== null) recorded.add(native_id);
    for (const cardId of recorded) {
      if (issueId !== undefined) bind(issueId, cardId);
      if (issueId === undefined || confirmed !== 1 || cardId !== native_id || !matches.includes(cardId)) unverified.add(cardId);
    }
  }
  // Old reverse receipts reserve the card. Only the durable forward receipt can retire its predecessor.
  const reverse = mirror.filter(({ direction }) => direction === "prepared-native");
  const reverseByCard = new Map(reverse.map(({ key, value }) => [key, value]));
  for (const { key: cardId, value: issueId } of reverse) {
    const active = prepared.get(issueId);
    if (active?.replacesTaskId && cardId !== active.taskId && reverseByCard.get(active.taskId) === issueId && !issuesByCard.has(cardId)) {
      historical.add(cardId);
    } else {
      const hasIndependentBinding = issuesByCard.get(cardId)?.has(issueId);
      bind(issueId, cardId);
      if (!active && !hasIndependentBinding) unverified.add(cardId);
    }
  }
  return { cards, issuesByCard, cardsByIssue, historical, unverified };
}

function resolveCanonical({ cards, issuesByCard, cardsByIssue, historical, unverified }, cardId, expectedIssueId) {
  const issues = issuesByCard.get(cardId);
  const issueId = expectedIssueId ?? issues?.values().next().value;
  const matches = cardsByIssue.get(issueId);
  if (historical.has(cardId)) return { reason: "historical_binding" };
  if (!issues?.size || !issueId || !issues.has(issueId)) return {
    reason: unverified.has(cardId) ? "card_unverified" : "missing_binding",
  };
  if (issues.size !== 1 || matches.size !== 1) return {
    reason: "ambiguous_binding", competingCards: [...new Set([...issues].flatMap((id) => [...cardsByIssue.get(id)]))].sort(),
  };
  if (!cards.has(cardId) || unverified.has(cardId)) return { reason: "card_unverified" };
  return { issueId, nativeStatus: cards.get(cardId) };
}

function confirmsHeldIntake(root, inputs, binding) {
  const { workspaceId, intakeKey, sourceRevision, cardId, boardIdentity, site, issueId } = binding;
  if (boardIdentity !== inputs.boardIdentity || site !== inputs.scope.site ||
      typeof workspaceId !== "string" || !/^workspace_[A-Za-z0-9._-]{1,128}$/.test(workspaceId) ||
      typeof intakeKey !== "string" || !/^intake_[a-f0-9-]{36}$/.test(intakeKey) ||
      typeof sourceRevision !== "string" || !/^[a-f0-9]{64}$/.test(sourceRevision)) return false;
  const ledger = new DatabaseSync(join(root, "operations.sqlite"), { readOnly: true, timeout: 500 });
  try {
    const records = ledger.prepare("SELECT id,workspace,source,payload,confirmed FROM ticket_intakes WHERE board=? AND native_id=? LIMIT 2")
      .all(boardIdentity, cardId);
    if (records.length !== 1) return false;
    const [record] = records;
    const source = JSON.parse(record.source);
    const original = JSON.parse(record.payload);
    if (record.id !== intakeKey || record.workspace !== workspaceId || record.confirmed !== 1 ||
        source?.provider !== "jira" || source.site !== site || source.issueId !== issueId ||
        original?.workspaceId !== workspaceId || original.revision !== sourceRevision ||
        original.source?.provider !== "jira" || original.source.site !== site) return false;
  } finally { ledger.close(); }
  const { home, scope: { board } } = inputs;
  const boardPath = board === "default" ? join(home, "kanban.db") : join(home, "kanban", "boards", board, "kanban.db");
  const native = new DatabaseSync(boardPath, { readOnly: true, timeout: 500 });
  try {
    return Boolean(native.prepare(`SELECT 1 FROM tasks WHERE id=? AND idempotency_key=? AND status='blocked'
      AND assignee IS NULL AND claim_lock IS NULL AND claim_expires IS NULL AND worker_pid IS NULL
      AND current_run_id IS NULL AND started_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM task_runs WHERE task_id=?)`).get(cardId, intakeKey, cardId));
  } finally { native.close(); }
}

function sameScope(left, right) {
  return left && right && ["cloudId", "site", "issueId", "board", "cardId"].every((key) => left[key] === right[key]);
}

function sameJiraReceipt(left, right) {
  return left && right && sameScope(left.scope, right.scope) && left.boardIdentity === right.boardIdentity &&
    left.updatedAt === right.updatedAt && left.statusId === right.statusId && left.statusName === right.statusName;
}

function advanceJiraCursor(db, scope, version, status) {
  const identity = JSON.stringify([scope.cloudId, scope.site, scope.issueId]);
  const observed = db.prepare(`INSERT INTO issue_cursor(identity, version, status, conflict)
    VALUES (?, ?, ?, 0) ON CONFLICT(identity) DO UPDATE SET
      version = max(issue_cursor.version, excluded.version),
      status = CASE WHEN excluded.version > issue_cursor.version THEN excluded.status ELSE issue_cursor.status END,
      conflict = CASE WHEN excluded.version > issue_cursor.version THEN 0
        WHEN excluded.version = issue_cursor.version AND excluded.status <> issue_cursor.status THEN 1
        ELSE issue_cursor.conflict END
    RETURNING version, conflict`).get(identity, version, JSON.stringify(status));
  if (observed.version > version) return "jira_stale";
  if (observed.conflict) return "jira_changed";
}

async function observeJira(jira, scope) {
  const started = Date.now();
  let issue;
  try {
    const result = await jira.call("getJiraIssue", {
      cloudId: scope.cloudId, issueIdOrKey: scope.issueId, fields: ["status", "updated"], view: "full",
    });
    issue = result.issue ?? result.issues?.nodes?.[0] ?? result.issues?.[0] ?? result;
  } catch { return { reason: "jira_unavailable" }; }
  if (typeof issue.id !== "string" || !issueIdentity.test(issue.id)) return { reason: "jira_unverified" };
  if (issue.id !== scope.issueId) return { reason: "wrong_issue_identity" };
  const { id, name, statusCategory } = issue.fields?.status ?? {};
  const rawUpdated = issue.fields?.updated;
  const version = typeof rawUpdated === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:?\d{2})$/.test(rawUpdated) ? Date.parse(rawUpdated) : NaN;
  if (typeof id !== "string" || !issueIdentity.test(id) || typeof name !== "string" || !name || name.length > 100 ||
      /[\p{Cc}\p{Cf}]/u.test(name) || !Number.isFinite(version) || version > Date.now() + 30_000) return { reason: "jira_unverified" };
  if (Date.now() - started > 30_000) return { reason: "jira_stale" };
  const categoryKey = statusCategory?.key;
  if (!["new", "indeterminate", "done"].includes(categoryKey)) return { reason: "jira_unverified" };
  return { version, status: { id, name, categoryKey } };
}

async function readReconciliation(root, { env = process.env, jira: connect = connectJira } = {}, request) {
  const onlyCard = request?.scope?.cardId ?? request?.held?.cardId;
  const unavailable = () => [decision(onlyCard ?? null, "reconciliation_unavailable")];
  let jira, db;
  try {
    const inputs = await reconciliationInputs(root, env);
    const { config, scope: base, boardIdentity } = inputs;
    const expectedIssueId = request?.scope?.issueId ?? request?.held?.issueId;
    if (request && (!cardIdentity.test(onlyCard) || !issueIdentity.test(expectedIssueId) ||
        (request.scope && !sameScope(request.scope, { ...base, cardId: onlyCard, issueId: expectedIssueId })))) {
      return [decision(onlyCard ?? null, "card_unverified")];
    }
    const observed = await observeCardBindings(root, inputs);
    const cardIds = request ? [onlyCard] : [...new Set([...observed.issuesByCard.keys(),
      ...observed.historical, ...observed.unverified, ...[...observed.cards].filter(([, status]) => status === "ready").map(([id]) => id)])].sort();
    const canonical = cardIds.map((id) => resolveCanonical(observed, id, expectedIssueId));
    const held = request?.held;
    if (held && !canonical[0].reason && !confirmsHeldIntake(root, inputs, held)) {
      return [decision(onlyCard, "card_unverified")];
    }
    if (canonical.filter(({ issueId }) => issueId).length > reconciliationLimit) return unavailable();

    let connectionRefusal;
    if (canonical.some(({ issueId }) => issueId)) {
      try {
        jira = await connect(config.codex);
        if (!await verifyJiraSite(jira, config)) connectionRefusal = "jira_site_unverified";
      } catch { connectionRefusal = "jira_unavailable"; }
    }
    const results = [];
    for (const [index, cardId] of cardIds.entries()) {
      const { issueId, nativeStatus, reason, competingCards } = canonical[index];
      if (reason) {
        results.push(decision(cardId, reason, competingCards && { competingCards }));
        continue;
      }
      const scope = { ...base, issueId, cardId };
      const jiraState = connectionRefusal ? { reason: connectionRefusal } : await observeJira(jira, scope);
      const unchanged = await inputs.unchanged();
      if (!unchanged && (jiraState.reason || !await inputs.sameJiraConnection())) return unavailable();
      if (jiraState.reason) {
        results.push(decision(cardId, jiraState.reason));
        continue;
      }
      const { version, status } = jiraState;
      if (!db) {
        db = new DatabaseSync(join(root, "jira-reconciliation.sqlite"), { timeout: 500 });
        db.exec("CREATE TABLE IF NOT EXISTS issue_cursor (identity TEXT PRIMARY KEY, version INTEGER NOT NULL, status TEXT NOT NULL, conflict INTEGER NOT NULL)");
      }
      let blocked, fresh;
      try {
        if (request && unchanged) fresh = resolveCanonical(await observeCardBindings(root, inputs), cardId, issueId);
      } finally {
        // Preserve the verified Jira revision even when the independent native read refuses admission.
        blocked = advanceJiraCursor(db, scope, version, status);
      }
      if (!unchanged) return unavailable();
      if (fresh && (fresh.reason || fresh.nativeStatus !== nativeStatus || (held && !confirmsHeldIntake(root, inputs, held)))) {
        results.push(decision(cardId, fresh.reason ?? "card_unverified",
          fresh.competingCards && { competingCards: fresh.competingCards }));
        continue;
      }
      const heldReceipt = held && { intakeKey: held.intakeKey, sourceRevision: held.sourceRevision, workspaceId: held.workspaceId };
      const receipt = { scope, boardIdentity, updatedAt: new Date(version).toISOString(),
        statusId: status.id, statusName: status.name, ...(heldReceipt && { held: heldReceipt }) };
      const expected = request?.expected;
      const jiraStatus = { issueId, id: status.id, name: status.name };
      const denial = blocked ?? (status.categoryKey === "done" || category(status.name) === "done" ? "jira_done"
        : category(status.name) === "blocked" ? "jira_on_hold"
        : expected !== undefined && (!sameJiraReceipt(receipt, expected) ||
          (heldReceipt && Object.keys(heldReceipt).some(key => heldReceipt[key] !== expected.held?.[key]))) ? "jira_changed"
        : status.categoryKey !== "new" || !admissionStatuses.has(status.name) ? "jira_unmapped"
        : nativeStatus !== (held ? "blocked" : "ready") ? "card_not_ready" : undefined);
      results.push(decision(cardId, denial ?? "eligible_for_approval",
        denial ? { jiraStatus } : { jiraStatus, receipt }));
    }
    await inputs.verifyOperationalDatabase();
    return await inputs.unchanged() ? results : unavailable();
  } catch { return unavailable(); }
  finally {
    db?.close();
    jira?.close();
  }
}

/** Preview native bindings and Jira workflow without writing either provider. */
export function previewJiraReconciliation(root, adapters) {
  return readReconciliation(root, adapters);
}

/** Always reads current providers. Supply the previous receipt when rechecking an approved candidate. */
export async function readJiraAdmission(root, scope, expected, adapters) {
  const [result] = await readReconciliation(root, adapters, { scope, expected });
  return result;
}

/** Qualify an unchanged, never-started held intake for the separately authorised adoption flow. */
export async function readHeldJiraAdmission(root, binding, expected, adapters) {
  const [result] = await readReconciliation(root, adapters, { held: binding, expected });
  return result;
}

/** Pure proposal for explicitly mapped, verified native run facts. This does not execute a transition. */
export function planJiraTransition(expected, current, native, allowlist, seen = []) {
  if (!sameJiraReceipt(expected, current) || typeof current.boardIdentity !== "string" ||
      !current.scope.cloudId || !current.scope.site || !issueIdentity.test(current.scope.issueId) ||
      !issueIdentity.test(current.statusId) || !Number.isFinite(Date.parse(current.updatedAt)) ||
      native?.verified !== true || !["running", "blocked"].includes(native.status) ||
      typeof native.runId !== "string" || !issueIdentity.test(native.runId) ||
      native.boardIdentity !== current.boardIdentity || native.board !== current.scope.board ||
      native.cardId !== current.scope.cardId) return;
  const choices = allowlist.filter((mapping) =>
    mapping.fromStatusId === current.statusId && mapping.nativeStatus === native.status);
  if (choices.length !== 1) return;
  const [{ transitionId, toStatusId }] = choices;
  if (typeof transitionId !== "string" || !issueIdentity.test(transitionId) ||
      typeof toStatusId !== "string" || !issueIdentity.test(toStatusId) || toStatusId === current.statusId) return;
  const proposal = {
    scope: current.scope, expected: { statusId: current.statusId, updatedAt: current.updatedAt },
    transitionId, toStatusId, runId: native.runId, nativeStatus: native.status,
  };
  const id = digest(JSON.stringify([current.boardIdentity, current.scope.cloudId, current.scope.site, current.scope.issueId,
    current.scope.board, current.scope.cardId, current.statusId, current.updatedAt, transitionId, toStatusId, native.runId, native.status]));
  if (!seen.includes(id)) return { id, ...proposal };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, root, ...extra] = process.argv.slice(2);
  if (command !== "--preview" || !root || extra.length) {
    console.error("Usage: node desktop-jira-mirror.mjs --preview <managed-state-directory>");
    process.exitCode = 2;
  } else {
    const rows = await previewJiraReconciliation(root);
    console.log(JSON.stringify(rows, null, 2));
    if (rows.some(({ reason }) => reason === "reconciliation_unavailable")) process.exitCode = 1;
  }
}
