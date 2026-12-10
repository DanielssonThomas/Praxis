import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { localOperatorGuard, readOperatorJson } from "@praxis/approvals/http";
import { desktopPresentationAllowed, desktopPresentationQuestion, prepareDesktopPresentation, workerReviewGrantDigest } from "@praxis/mcp";
import type { ManagedQuestionTools } from "@praxis/mcp";
import { readSettings } from "@praxis/settings";
import type { DesktopPresentationRequest } from "@praxis/state";
import { z } from "zod";
import type { workspaceRoutesFromEnv } from "./workspace/index.js";

const route = "/api/desktop/presentation";
const desktopId = z.uuid();
const operation = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("poll"), desktopId }),
  z.strictObject({ kind: z.literal("leave"), desktopId }),
  z.strictObject({ kind: z.literal("acknowledge"), desktopId, submissionId: z.uuid(), status: z.enum(["displayed", "dismissed"]) }),
]);

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

export function desktopPresentationRoutes(settings: string, workspaces: ReturnType<typeof workspaceRoutesFromEnv>,
  connected: () => Promise<string>, questions?: Pick<ManagedQuestionTools, "readScope">) {
  const digest = process.env.PRAXIS_OPERATOR_TOKEN_DIGEST;
  if (!digest || !workspaces) return;
  const guard = localOperatorGuard(digest);
  const epoch = randomUUID();
  let active: { desktop: string; release: () => void } | undefined;
  const close = () => {
    const lease = active;
    active = undefined;
    try { lease?.release(); } catch { /* An interrupted host's lease still expires. */ }
  };
  const serve = async (request: IncomingMessage, response: ServerResponse) => {
    if (request.url !== route) return false;
    const failure = guard(request);
    if (failure) { send(response, failure.status, { error: failure.error }); return true; }
    if (request.method !== "POST") { send(response, 405, { error: "Send a desktop presentation operation." }); return true; }
    const input = operation.safeParse(await readOperatorJson(request, 1024).catch(() => undefined));
    if (!input.success) { send(response, 400, { error: "Send a valid desktop presentation operation." }); return true; }
    const { data } = input;
    const desktop = `${epoch}/${data.desktopId}`;
    const release = () => { if (active?.desktop === desktop) close(); };
    try {
      if (data.kind === "leave" || await connected() !== "connected") {
        release();
        send(response, 200, { offer: null, automatic: false, accepted: false });
        return true;
      }
      const scope = await workspaces.presentationScope();
      if (!scope) throw new Error("Presentation requires a selected workspace.");
      const { store, workspaceId, binding, verify, currentAuthority } = scope;
      const automatic = (await readSettings(settings)).display.autoPresent;
      verify();
      const presentation = store.desktopPresentation;
      // Prepare lazy owner tables before the presentation transaction revalidates a question.
      void store.workerWorktrees;
      void store.managerDelegations;
      const currentGrant = (actor: { principalId: string; tokenDigest: string }) =>
        currentAuthority().find(({ principalId, tokenDigest }) => principalId === actor.principalId && tokenDigest === actor.tokenDigest);
      const question = presentation.questionForDesktop(desktop, workspaceId, binding, data.kind === "acknowledge" ? data.submissionId : undefined);
      const preparedGrant = question && currentGrant(question.actor);
      const preparedDigest = preparedGrant && workerReviewGrantDigest(preparedGrant);
      const prepared = question && preparedGrant && await prepareDesktopPresentation(store, preparedGrant, question.input, questions);
      verify();
      const authorized = (actor: { principalId: string; tokenDigest: string }, candidate: DesktopPresentationRequest) => {
        verify();
        const grant = currentGrant(actor);
        if (!grant) return false;
        const direct = desktopPresentationAllowed(store, grant, candidate);
        if (direct || candidate.target !== "worker_question") return direct;
        if (!question || question.actor.principalId !== actor.principalId || question.actor.tokenDigest !== actor.tokenDigest ||
            JSON.stringify(question.input) !== JSON.stringify(candidate)) return;
        return preparedDigest === workerReviewGrantDigest(grant) && prepared?.() === true;
      };
      if (data.kind === "poll") {
        const lease = presentation.poll(desktop, workspaceId, binding, authorized);
        if (lease) active = { desktop, release: () => presentation.leave(desktop) };
        const offered = lease?.offer;
        const current = offered && desktopPresentationQuestion(store, offered);
        const offer = offered?.target === "worker_question" ? (current ? { ...offered, question: current.question } : null) : offered ?? null;
        verify();
        send(response, 200, { offer, displayedQuestion: lease?.displayedQuestion, automatic, accepted: Boolean(lease) });
      } else {
        const accepted = presentation.acknowledge(desktop, workspaceId, binding, data.submissionId, data.status, authorized);
        send(response, 200, { offer: null, automatic, accepted });
      }
    } catch {
      release();
      send(response, 503, { error: "The desktop presentation channel is unavailable." });
    }
    return true;
  };
  return { serve, close };
}
