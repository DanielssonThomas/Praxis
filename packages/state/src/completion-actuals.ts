import type { DatabaseSync } from "node:sqlite";
import { completionAttemptSchema, type CompletionAttempt, type ForecastIdentity, type TaskId } from "@praxis/contracts";

/** Observations may fill missing fields, never change a known pair. */
export class CompletionActuals {
  constructor(private db: DatabaseSync, private transaction: <T>(fn: () => T) => T) {
    db.exec(`CREATE TABLE IF NOT EXISTS completion_attempts (
      runtime TEXT NOT NULL, session TEXT NOT NULL, attempt TEXT NOT NULL, task TEXT NOT NULL,
      board TEXT, card TEXT, payload TEXT NOT NULL, PRIMARY KEY(runtime,session,attempt)
    ) STRICT; CREATE INDEX IF NOT EXISTS completion_by_card ON completion_attempts(board,card);
    CREATE INDEX IF NOT EXISTS completion_by_task ON completion_attempts(task)`);
  }

  observe(value: CompletionAttempt) {
    const receipt = completionAttemptSchema.parse(value);
    return this.transaction(() => {
      const { runtime, sessionId, attemptId, taskId, ticket } = receipt;
      const key = [runtime, sessionId, attemptId];
      const row = this.db.prepare('SELECT payload FROM completion_attempts WHERE runtime=? AND session=? AND attempt=?').get(...key);
      if (row) {
        const prior = completionAttemptSchema.parse(JSON.parse(String(row.payload)));
        for (const k of Object.keys(receipt) as (keyof CompletionAttempt)[]) {
          if (receipt[k] !== undefined && prior[k] !== undefined && JSON.stringify(receipt[k]) !== JSON.stringify(prior[k])) {
            throw new Error('Conflicting evidence for the same completion attempt');
          }
        }
        const merged = JSON.stringify(completionAttemptSchema.parse({ ...prior, ...Object.fromEntries(Object.entries(receipt).filter(([,v]) => v !== undefined)) }));
        if (row.payload !== merged) this.db.prepare('UPDATE completion_attempts SET payload=?,board=COALESCE(board,?),card=COALESCE(card,?) WHERE runtime=? AND session=? AND attempt=?')
          .run(merged,ticket?.board ?? null,ticket?.cardId ?? null,...key);
      } else this.db.prepare('INSERT INTO completion_attempts VALUES(?,?,?,?,?,?,?)')
        .run(...key,taskId,ticket?.board ?? null,ticket?.cardId ?? null,JSON.stringify(receipt));
    });
  }

  history(identity: ForecastIdentity | TaskId): CompletionAttempt[] {
    const rows = typeof identity === 'string'
      ? this.db.prepare('SELECT payload FROM completion_attempts WHERE task=? ORDER BY session,attempt').all(identity)
      : this.db.prepare('SELECT payload FROM completion_attempts WHERE board=? AND card=? ORDER BY session,attempt').all(identity.board,identity.cardId);
    return rows.map(({payload}) => completionAttemptSchema.parse(JSON.parse(String(payload))));
  }
}