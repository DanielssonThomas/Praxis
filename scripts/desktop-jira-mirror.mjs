import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
    const site = await jira.call("getAccessibleAtlassianResources", {});
    if (
      !(site.resources ?? site)?.some?.(
        (s) =>
          s.cloudId === config.cloudId &&
          new URL(s.url).hostname === config.site,
      )
    )
      throw Error("Codex has no access to the selected site.");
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
