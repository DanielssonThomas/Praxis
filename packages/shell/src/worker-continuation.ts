import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { ManagerResume } from "@praxis/state";

export function matchesRecoveryBoard(path: string, expected: ManagerResume["recoveryBoard"]) {
  if (!expected || realpathSync.native(path) !== path) return false;
  const file = lstatSync(path, { bigint: true });
  return file.isFile() && file.nlink === 1n && file.ino !== 0n && file.dev.toString() === expected.device &&
    file.ino.toString() === expected.file;
}

export function observeContinuation(record: ManagerResume, successor?: { run: number; claim: string }) {
  const { operation, digest, scope } = record.admission;
  const { board, card, prior, questionId, replyId, answer, priorClaim } = scope;
  if (!questionId || !replyId || !answer || !priorClaim) return false;
  try {
    if (!matchesRecoveryBoard(board, record.recoveryBoard)) return false;
    const database = new DatabaseSync(board, { readOnly: true, timeout: 250 });
    try {
      database.exec("BEGIN");
      const receipts = database.prepare(`SELECT payload FROM task_events WHERE task_id=? AND run_id=?
        AND kind='admitted_question_continuation' AND json_extract(payload,'$.operation')=?
        AND json_extract(payload,'$.digest')=? AND json_extract(payload,'$.released')='todo' LIMIT 2`)
        .all(card, prior, operation, digest);
      if (receipts.length !== 1 || typeof receipts[0].payload !== "string" || receipts[0].payload.length > 1024) return false;
      const receipt = JSON.parse(receipts[0].payload);
      if (receipt.questionId !== questionId || receipt.replyId !== replyId ||
          !Number.isSafeInteger(receipt.commentId) || receipt.commentId <= 0 ||
          !database.prepare("SELECT 1 FROM task_comments WHERE id=? AND task_id=? AND author='native-recovery' AND body=?")
            .get(receipt.commentId, card, `Operator-reviewed answer to Worker question ${questionId} (reply ${replyId}).\n\n${answer}`)) return false;
      if (successor) {
        const previous = database.prepare(`SELECT claim_lock FROM task_runs WHERE id=? AND task_id=?
          AND status='blocked' AND outcome='blocked' AND ended_at IS NOT NULL`).get(prior, card);
        const first = database.prepare(`SELECT id,claim_lock FROM task_runs WHERE task_id=? AND id>?
          ORDER BY id LIMIT 1`).get(card, prior);
        const current = database.prepare(`SELECT r.claim_lock FROM tasks t JOIN task_runs r
          ON r.id=t.current_run_id AND r.task_id=t.id WHERE t.id=? AND t.status='running' AND t.current_run_id=?
          AND t.claim_lock=r.claim_lock AND t.claim_expires>unixepoch() AND r.status='running' AND r.ended_at IS NULL
          AND r.id=(SELECT max(id) FROM task_runs WHERE task_id=t.id)`).get(card, successor.run);
        const claim = (value: unknown) => typeof value === "string" && createHash("sha256").update(value).digest("hex");
        if (claim(previous?.claim_lock) !== priorClaim || first?.id !== successor.run ||
            first.claim_lock !== current?.claim_lock || claim(current?.claim_lock) !== successor.claim) return false;
      }
    } finally { database.close(); }
    return matchesRecoveryBoard(board, record.recoveryBoard);
  } catch { return false; }
}
