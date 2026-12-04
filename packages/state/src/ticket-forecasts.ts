import type { DatabaseSync } from "node:sqlite";
import { forecastIdentitySchema, operatorForecastEditSchema, ticketForecastDraftSchema, ticketForecastSchema } from "@praxis/contracts";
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
      return this.insert(draft, revision);
    });
  }

  /** Check selected-workspace authority and persist the operator's exact receipt in one transaction. */
  saveOperatorBaseline(input: unknown, authorize: () => boolean) {
    const { board, cardId, workspaceId, requestId, expectedRevision, basis, ranges } = operatorForecastEditSchema.parse(input);
    const identity = { board, cardId };
    return this.transaction(() => {
      if (!authorize()) return { status: "unauthorized" as const };
      const history = this.history(identity);
      const replay = history.find((forecast) => forecast.operatorEdit?.requestId === requestId);
      if (replay) {
        return replay.operatorEdit?.workspaceId === workspaceId && replay.revision === expectedRevision + 1 &&
          replay.basis === basis && JSON.stringify(replay.ranges) === JSON.stringify(ranges)
          ? { status: "saved" as const, forecast: replay } : { status: "stale" as const };
      }
      const prior = history.at(-1);
      if (!prior || prior.revision !== expectedRevision || prior.comparableCount !== 0) return { status: "stale" as const };
      const forecast = this.insert({
        schemaVersion: 1, identity, dimensions: prior.dimensions,
        ...(prior.dimensionBasis && { dimensionBasis: prior.dimensionBasis }),
        createdAt: new Date().toISOString(), ranges, confidence: "provisional", basis, comparableCount: 0,
        cost: { kind: "unknown_rate" }, operatorEdit: { workspaceId, requestId },
      }, expectedRevision + 1);
      return { status: "saved" as const, forecast };
    });
  }

  private insert(draft: TicketForecastDraft, revision: number): TicketForecast {
    const record = ticketForecastSchema.parse({ ...draft, revision });
    this.database.prepare("INSERT INTO ticket_forecasts(board, card_id, revision, payload) VALUES (?, ?, ?, ?)")
      .run(record.identity.board, record.identity.cardId, revision, JSON.stringify(record));
    return record;
  }

  history(input: ForecastIdentity): TicketForecast[] {
    const identity = forecastIdentitySchema.parse(input);
    return this.database.prepare("SELECT payload FROM ticket_forecasts WHERE board = ? AND card_id = ? ORDER BY revision")
      .all(identity.board, identity.cardId)
      .map((row) => ticketForecastSchema.parse(JSON.parse(String(row.payload))));
  }
}
