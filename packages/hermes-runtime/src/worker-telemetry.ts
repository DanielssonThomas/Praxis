import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type WorkerTelemetryInput = {
  home: string; profile: string; cwd: string; startedAt: string; endedAt?: string; after: number; limit: number;
};
export type WorkerTelemetry = {
  status: 'observed' | 'unavailable' | 'unknown' | 'gap';
  events: { sequence: number; at: string; tool: string; outcome: 'unknown' }[];
  more: boolean;
};

const tools = new Set(['terminal', 'read_file', 'search_files', 'patch', 'write_file', 'process_manage',
  'kanban_heartbeat', 'kanban_show', 'kanban_complete', 'kanban_block', 'kanban_comment']);
const empty = (status: WorkerTelemetry['status']): WorkerTelemetry => ({ status, events: [], more: false });

type RunWindow = Omit<WorkerTelemetryInput, 'after' | 'limit'>;
type NativeSession = { db: DatabaseSync; id: string; start: number; upper: '<' | '<='; boundary: number };

// Verify a single session in one read transaction. Neither caller reads transcript bodies or arguments.
function withWorkerSession<T>(input: RunWindow, timeout: number, missing: (reason: 'unknown' | 'unavailable') => T,
  read: (session: NativeSession) => T): T {
  try {
    const { home, profile, cwd, startedAt, endedAt } = input;
    if (!isAbsolute(home) || resolve(home) !== home || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(profile) ||
        typeof cwd !== 'string' || !cwd) return missing('unavailable');
    const parseTime = (value: string) => {
      const time = Date.parse(value);
      return Number.isFinite(time) && new Date(time).toISOString() === value ? time / 1000 : NaN;
    };
    const start = parseTime(startedAt), end = endedAt === undefined ? Date.now() / 1000 : parseTime(endedAt);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return missing('unavailable');
    // Hermes stores task_runs.ended_at in seconds, while messages retain fractions.
    // Match the same window for session uniqueness, the cursor and the result page.
    const wholeSecond = endedAt !== undefined && Number.isInteger(end);
    const upper = wholeSecond ? '<' : '<=';
    const boundary = wholeSecond ? end + 1 : end;
    const profiles = join(home, 'profiles'), directory = join(profiles, profile), path = join(directory, 'state.db');
    for (const dir of [home, profiles, directory]) {
      if (realpathSync.native(dir) !== dir || !lstatSync(dir).isDirectory()) return missing('unavailable');
    }
    if (realpathSync.native(path) !== path || !lstatSync(path).isFile()) return missing('unavailable');
    const db = new DatabaseSync(path, { readOnly: true, timeout });
    try {
      db.exec('BEGIN');
      const sessions = db.prepare(`SELECT id FROM sessions WHERE source='kanban' AND cwd=? AND started_at>=? AND started_at${upper}? LIMIT 2`)
        .all(cwd, start, boundary);
      if (sessions.length !== 1 || typeof sessions[0].id !== 'string' || !sessions[0].id) return missing('unknown');
      return read({ db, id: sessions[0].id, start, upper, boundary });
    } finally { db.close(); }
  } catch { return missing('unavailable'); }
}

export function readWorkerTelemetry(input: WorkerTelemetryInput): WorkerTelemetry {
  if (!input || !Number.isSafeInteger(input.after) || input.after < 0 ||
      !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 1000) return empty('unavailable');
  const { after, limit } = input;
  return withWorkerSession<WorkerTelemetry>(input, 500, empty, ({ db, id, start, upper, boundary }) => {
    if (after > 0 && !db.prepare(`SELECT id FROM messages WHERE session_id=? AND role='tool' AND id=? AND timestamp>=? AND timestamp${upper}?`)
      .get(id, after, start, boundary)) return empty('gap');
    const rows = db.prepare(`SELECT id, timestamp, tool_name FROM messages WHERE session_id=? AND role='tool' AND id>? AND timestamp>=? AND timestamp${upper}? ORDER BY id ASC LIMIT ?`)
      .all(id, after, start, boundary, limit + 1);
    const events: WorkerTelemetry['events'] = rows.slice(0, limit).map(row => {
      if (typeof row.id !== 'number' || !Number.isSafeInteger(row.id) || row.id <= 0 ||
          typeof row.timestamp !== 'number' || !Number.isFinite(row.timestamp)) throw new Error();
      return { sequence: row.id, at: new Date(row.timestamp * 1000).toISOString(),
        tool: typeof row.tool_name === 'string' && tools.has(row.tool_name) ? row.tool_name : 'other', outcome: 'unknown' };
    });
    return { status: 'observed', events, more: rows.length > limit };
  });
}

type Counts = { inputTokens: number; outputTokens: number };
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Called by background accounting after the native owner has confirmed worker exit. */
export function readClosedWorkerUsage(input: RunWindow): Counts | undefined {
  if (!input?.endedAt || Date.parse(input.endedAt) > Date.now()) return;
  // A busy or old runtime can be checked again without delaying the host.
  return withWorkerSession<Counts | undefined>(input, 0, () => undefined, ({ db, id }) => {
    // The session may close after the board records completion. Its start identifies the attempt.
    const row = db.prepare(`SELECT input_tokens, output_tokens, api_call_count FROM sessions
      WHERE id=? AND typeof(ended_at) IN ('integer','real') AND ended_at>=started_at AND ended_at<=?`).get(id, Date.now() / 1000);
    if (!row || !count(row.api_call_count) || !row.api_call_count || !count(row.input_tokens) ||
        !count(row.output_tokens) || !Number.isSafeInteger(row.input_tokens + row.output_tokens) ||
        (!row.input_tokens && !row.output_tokens)) return;
    return { inputTokens: row.input_tokens, outputTokens: row.output_tokens };
  });
}
