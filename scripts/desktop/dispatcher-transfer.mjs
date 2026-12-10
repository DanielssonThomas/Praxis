import { createHash } from "node:crypto";

const unavailable = "An exact prepared dispatcher transfer is unavailable.";

function requireEvidence(condition) {
  if (!condition) throw new Error(unavailable);
}

function idleBoard(state) {
  return state.verifiedIdle === true && state.claims?.active === 0 &&
    state.claims.queued === 0 && state.claims.uncertain === 0;
}

function idleRole(owner) {
  return owner.state === "stopped" || (owner.state === "ready" && owner.idle === true);
}

function originalOwners(state) {
  requireEvidence(state && typeof state.board === "string" && state.board.length > 0 &&
    state.dispatcher === "manager" && idleBoard(state));
  const { manager, worker } = state;
  requireEvidence(manager.binding !== worker.binding && manager.incarnation !== worker.incarnation &&
    manager.dispatch === true && typeof worker.dispatch === "boolean");
  for (const owner of [manager, worker]) {
    requireEvidence(typeof owner.binding === "string" && owner.binding.length > 0 &&
      typeof owner.incarnation === "string" && owner.incarnation.length > 0 &&
      owner.state === "ready" && owner.idle === true && owner.pause === undefined);
  }
  return {
    board: state.board,
    ...(state.queue !== undefined && { queue: state.queue }),
    manager: { binding: manager.binding, incarnation: manager.incarnation },
    worker: { binding: worker.binding, incarnation: worker.incarnation, dispatch: worker.dispatch },
  };
}

function fingerprint(scope, owners, workerRuntime) {
  const review = workerRuntime === undefined ? [scope, owners] : [scope, owners, workerRuntime];
  return createHash("sha256").update(JSON.stringify(review)).digest("hex");
}

export async function reviewDispatcherTransfer(scope, { verifyScope, native, workerRuntime }) {
  verifyScope(scope);
  const owners = originalOwners(await native.read());
  verifyScope(scope);
  return { board: owners.board, proof: fingerprint(scope, owners, workerRuntime) };
}

function originalRole(state, intent, which) {
  return state[which].incarnation === intent.owners[which].incarnation && idleRole(state[which]);
}

function replacementRole(state, intent, which) {
  const role = state[which];
  return role.state === "ready" && role.incarnation !== intent.owners[which].incarnation &&
    typeof role.incarnation === "string" && role.incarnation.length > 0 && role.startIntent === intent.id &&
    (which !== "worker" || intent.workerRuntime === undefined || role.runtime === intent.workerRuntime);
}

function holdsPause(state, intent) {
  return state.manager.pause === intent.id && state.worker.pause === intent.id;
}

function transferred(state, intent) {
  return state.dispatcher === "worker" && state.manager.dispatch === false &&
    state.worker.dispatch === true && replacementRole(state, intent, "manager") &&
    replacementRole(state, intent, "worker");
}

// The local operator supplies the reviewed proof, and a durable journal serializes the whole
// transition. Native ports must compare each observation again at mutation admission, while
// guarding the exact process, board, and owned pause receipt for that action.
export async function applyDispatcherTransfer({ id, scope, proof }, { journal, verifyScope, native, workerRuntime }) {
  requireEvidence(typeof id === "string" && id.length > 0 && typeof scope === "string" && scope.length > 0);
  const authorize = () => verifyScope(scope);
  return journal.withWriter(async () => {
    authorize();
    let intent = await journal.read();
    if (intent) {
      requireEvidence(intent.id === id && intent.scope === scope && intent.proof === proof && intent.workerRuntime === workerRuntime);
    } else {
      const owners = originalOwners(await native.read());
      requireEvidence(fingerprint(scope, owners, workerRuntime) === proof);
      authorize();
      intent = { id, scope, proof, owners, phase: "planned", ...(workerRuntime !== undefined && { workerRuntime }) };
      await journal.write(intent);
    }
    const receipt = { board: intent.owners.board, dispatcher: intent.owners.worker.binding };
    async function read() {
      const state = await native.read();
      authorize();
      requireEvidence(state && state.board === intent.owners.board &&
        state.manager.binding === intent.owners.manager.binding && state.worker.binding === intent.owners.worker.binding);
      if (intent.phase !== "published" && intent.phase !== "complete") {
        requireEvidence(intent.owners.queue === undefined
          ? (state.claims?.dormant ?? 0) === 0
          : state.queue === intent.owners.queue);
      }
      for (const owner of [state.manager, state.worker]) {
        requireEvidence(owner.pause === undefined || owner.pause === id);
      }
      return state;
    }
    async function advance(phase) {
      authorize();
      intent = { ...intent, phase };
      await journal.write(intent);
    }
    function guard(state) {
      return { intent, observed: state, authorize };
    }

    if (intent.phase === "planned") {
      for (const which of ["manager", "worker"]) {
        const state = await read();
        requireEvidence(idleBoard(state) && state.dispatcher === "manager" &&
          originalRole(state, intent, "manager") && state.manager.state === "ready" &&
          originalRole(state, intent, "worker") && state.worker.state === "ready" &&
          state.manager.dispatch === true && state.worker.dispatch === intent.owners.worker.dispatch);
        if (state[which].pause === undefined) await native.pause(which, id, guard(state));
      }
      requireEvidence(holdsPause(await read(), intent));
      await advance("paused");
    }

    if (intent.phase === "paused") {
      for (const which of ["manager", "worker"]) {
        const state = await read();
        requireEvidence(holdsPause(state, intent) && idleBoard(state) &&
          originalRole(state, intent, "manager") && originalRole(state, intent, "worker") &&
          state.dispatcher === (state.manager.state === "ready" ? "manager" : "none"));
        if (state[which].state === "ready") await native.stop(which, id, guard(state));
      }
      const state = await read();
      requireEvidence(holdsPause(state, intent) && idleBoard(state) && state.dispatcher === "none" &&
        originalRole(state, intent, "manager") && state.manager.state === "stopped" &&
        originalRole(state, intent, "worker") && state.worker.state === "stopped");
      await advance("drained");
    }

    if (intent.phase === "drained") {
      const state = await read();
      requireEvidence(holdsPause(state, intent) && idleBoard(state) && state.dispatcher === "none" &&
        originalRole(state, intent, "manager") && state.manager.state === "stopped" &&
        originalRole(state, intent, "worker") && state.worker.state === "stopped");
      if (state.manager.dispatch !== false || state.worker.dispatch !== true) await native.configure(guard(state));
      await advance("configured");
    }

    if (intent.phase === "configured") {
      let state = await read();
      requireEvidence(holdsPause(state, intent) && idleBoard(state) && state.manager.dispatch === false &&
        state.worker.dispatch === true && originalRole(state, intent, "manager") && state.manager.state === "stopped");
      if (state.worker.state === "stopped") {
        requireEvidence(originalRole(state, intent, "worker") && state.dispatcher === "none");
        await native.start("worker", id, guard(state));
        state = await read();
      }
      requireEvidence(holdsPause(state, intent) && idleBoard(state) && state.dispatcher === "worker" &&
        replacementRole(state, intent, "worker") && state.worker.idle === true);
      await advance("worker_ready");
    }

    if (intent.phase === "worker_ready") {
      let state = await read();
      requireEvidence(holdsPause(state, intent) && idleBoard(state) && state.dispatcher === "worker" &&
        state.manager.dispatch === false && state.worker.dispatch === true &&
        replacementRole(state, intent, "worker") && state.worker.idle === true);
      if (state.manager.state === "stopped") {
        requireEvidence(originalRole(state, intent, "manager"));
        await native.start("manager", id, guard(state));
        state = await read();
      }
      requireEvidence(holdsPause(state, intent) && idleBoard(state) && transferred(state, intent) &&
        state.manager.idle === true && state.worker.idle === true);
      await advance("ready");
    }

    if (intent.phase === "ready") {
      const state = await read();
      requireEvidence(holdsPause(state, intent) && idleBoard(state) && transferred(state, intent) &&
        state.manager.idle === true && state.worker.idle === true);
      await native.publish(receipt, guard(state));
      await advance("published");
    }

    if (intent.phase === "published") {
      for (const which of ["worker", "manager"]) {
        const state = await read();
        requireEvidence(transferred(state, intent));
        if (state[which].pause === id) await native.resume(which, id, guard(state));
      }
      const state = await read();
      requireEvidence(transferred(state, intent) && [state.worker, state.manager].every(owner => owner.pause === undefined));
      await advance("complete");
    }

    requireEvidence(intent.phase === "complete");
    authorize();
    return receipt;
  });
}
