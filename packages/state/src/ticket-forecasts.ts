import type { DatabaseSync } from "node:sqlite";
import { forecastIdentitySchema, ticketForecastDraftSchema, ticketForecastSchema } from "@praxis/contracts";
import type { ForecastIdentity, TicketForecast, TicketForecastDraft } from "@praxis/contracts";

export function initializeTicketForecasts(database: DatabaseSync): void {
  database.exec(`CREATE TABLE IF NOT EXISTS ticket_forecasts (
    board TEXT NOT NULL, card_id TEXT NOT NULL, revision INTEGER NOT NULL,
    payload TEXT NOT NULL, PRIMARY KEY(board, card_id, revision)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS ticket_forecast_queue (
    board TEXT NOT NULL, card_id TEXT NOT NULL, PRIMARY KEY(board, card_id)
  ) STRICT`);
}

/** Append-only per-card forecast history. Revision allocation and append are atomic across connections. */
export class TicketForecasts {
  constructor(private readonly database: DatabaseSync, private readonly transaction: <T>(fn: () => T) => T) {}

  /** The durable key survives restart even when a card has no usable measurements yet. */
  enqueue(input: ForecastIdentity): boolean {
    const { board, cardId } = forecastIdentitySchema.parse(input);
    return this.database.prepare(`INSERT INTO ticket_forecast_queue(board,card_id) VALUES(?,?)
      ON CONFLICT(board,card_id) DO NOTHING`).run(board, cardId).changes === 1;
  }

  append(input: TicketForecastDraft): TicketForecast {
    return this.appendRevision(input);
  }

  /** Concurrent list/intake observations cannot create competing revisions. */
  appendRevision(input: TicketForecastDraft, expected?: number): TicketForecast {
    const draft = ticketForecastDraftSchema.parse(input);
    return this.transaction(() => {
      const { board, cardId } = draft.identity;
      const row = this.database.prepare("SELECT COALESCE(MAX(revision), 0) AS revision FROM ticket_forecasts WHERE board = ? AND card_id = ?").get(board, cardId);
      const revision = Number(row!.revision) + 1;
      if (expected !== undefined && expected !== revision - 1) return this.history(draft.identity).at(-1)!;
      const record = ticketForecastSchema.parse({ ...draft, revision });
      this.database.prepare("INSERT INTO ticket_forecasts(board, card_id, revision, payload) VALUES (?, ?, ?, ?)")
        .run(board, cardId, revision, JSON.stringify(record));
      return record;
    });
  }

  history(input: ForecastIdentity): TicketForecast[] {
    const identity = forecastIdentitySchema.parse(input);
    return this.database.prepare("SELECT payload FROM ticket_forecasts WHERE board = ? AND card_id = ? ORDER BY revision")
      .all(identity.board, identity.cardId)
      .map((row) => ticketForecastSchema.parse(JSON.parse(String(row.payload))));
  }
}
