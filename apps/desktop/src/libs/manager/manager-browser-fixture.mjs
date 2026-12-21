export function installManagerFixture({
  history = [], context = null, setupRequired = false, skills = [], tools = [], refusedPrompts = [],
  briefing = { availability: "current" },
  deviceOperator = false, workspaceInit = null, workspaceHistory = [], failFirstWorkspaceInit = false,
  workflowResponses = {}, delegationResponses = {}, activityCards = [],
} = {}) {
  const callbacks = new Map();
  const streams = [];
  const initRequests = [];
  const workflowRequests = [];
  const delegationRequests = [];
  const briefingRequests = [];
  let nextWorkspace;
  let pendingWorkspace;
  let callbackId = 0;
  window.isTauri = true;
  window.__TAURI_INTERNALS__ = {
    transformCallback(callback) {
      callbacks.set(++callbackId, callback);
      return callbackId;
    },
    unregisterCallback(id) { callbacks.delete(id); },
    async invoke(command, args) {
      switch (command) {
        case "review_desktop_request": {
          if (args.operation.kind === "list") return { items: [] };
          throw new Error("Unconfigured desktop review");
        }
        case "host_status": return { stage: "ready", nodeVersion: "24.22.3", managerConnection: "connected", deviceOperator };
        case "unlock_manager":
          if (setupRequired) throw { code: "setup_required", message: "Configure the local operator and named Hermes manager." };
          if (nextWorkspace) {
            const selection = nextWorkspace;
            nextWorkspace = undefined;
            await new Promise((resolve) => { pendingWorkspace = { id: selection.init.workspaceId, resolve }; });
            pendingWorkspace = undefined;
            workspaceInit = selection.init;
            workspaceHistory = selection.history;
          }
          return { messages: history, context, workspaceInit, workspaceHistory };
        case "lock_manager": return;
        case "read_manager_briefing": return structuredClone(briefing);
        case "confirm_manager_briefing":
          briefingRequests.push(args.request);
          return { requestId: "event_briefing_fixture" };
        case "manager_catalog": return args.kind === "skills" ? skills : tools;
        case "manager_workflow":
          workflowRequests.push(args.request);
          return workflowResponses[args.request.kind];
        case "manager_delegation":
          delegationRequests.push(args.request);
            return { collaboration: null, collaborations: [], ...delegationResponses[args.request.kind] };
        case "unlock_activity":
        case "read_activity":
          return structuredClone(activityCards);
        case "reset_manager":
          history = [];
          context = null;
          return;
        case "manager_turn": {
          if (args.request.intent) initRequests.push(args.request);
          if (args.request.intent && failFirstWorkspaceInit) {
            failFirstWorkspaceInit = false;
            throw { code: "unavailable", message: "The workspace skill could not start." };
          }
          if (refusedPrompts.includes(args.request.prompt)) {
            throw { code: "invalid_input", message: "The manager could not accept this turn." };
          }
          return new Promise((resolve, reject) => {
            streams.push({ request: args.request, id: args.output.id, index: 0, resolve, reject });
          });
        }
        default: throw new Error(`Unexpected fixture command: ${command}`);
      }
    },
  };
  // Fixtures supply the same IPC frames as Tauri, without a native host or an operator credential.
  window.managerFixture = {
    requests: () => streams.map(({ request }) => request),
    briefingRequests: () => briefingRequests,
    initRequests: () => initRequests,
    workflowRequests: () => workflowRequests,
    delegationRequests: () => delegationRequests,
    prepareWorkspace: (init, history) => { nextWorkspace = { init, history }; },
    awaitingWorkspace: () => Boolean(pendingWorkspace),
    pendingWorkspaceId: () => pendingWorkspace?.id,
    finishWorkspace: () => pendingWorkspace?.resolve(),
    addSkill: (skill) => skills.push(skill),
    emit(message, stream = streams.length - 1) {
      const current = streams[stream];
      callbacks.get(current.id)({ index: current.index++, message });
    },
    finish() {
      const current = streams.at(-1);
      callbacks.get(current.id)({ index: current.index, end: true });
      current.resolve(null);
    },
    disconnect() {
      streams.at(-1).reject({ code: "interrupted", message: "The manager stream was interrupted. Reconnect to continue." });
    },
  };
}
