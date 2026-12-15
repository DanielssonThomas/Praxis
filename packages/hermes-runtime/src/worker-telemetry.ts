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

/** Read only a verified native run's metadata; never retrieve transcript bodies or arguments. */
export function readWorkerTelemetry(input: WorkerTelemetryInput): WorkerTelemetry {
  try {
    const { home, profile, cwd, startedAt, endedAt, after, limit } = input;
    if (!isAbsolute(home) || resolve(home) !== home || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(profile) ||
        typeof cwd !== 'string' || !cwd || !Number.isSafeInteger(after) || after < 0 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) return empty('unavailable');
    const parseTime = (value: string) => {
      const time = Date.parse(value);
      return Number.isFinite(time) && new Date(time).toISOString() === value ? time / 1000 : NaN;
    };
    const start = parseTime(startedAt), end = endedAt === undefined ? Date.now() / 1000 : parseTime(endedAt);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return empty('unavailable');
    // Hermes stores task_runs.ended_at in seconds, while messages retain fractions.
    // Match the same window for session uniqueness, the cursor and the result page.
    const wholeSecond = endedAt !== undefined && Number.isInteger(end);
    const upper = wholeSecond ? '<' : '<=';
    const boundary = wholeSecond ? end + 1 : end;
    const profiles = join(home, 'profiles'), directory = join(profiles, profile), path = join(directory, 'state.db');
    for (const dir of [home, profiles, directory]) {
      if (realpathSync.native(dir) !== dir || !lstatSync(dir).isDirectory()) return empty('unavailable');
    }
    if (realpathSync.native(path) !== path || !lstatSync(path).isFile()) return empty('unavailable');
    const db = new DatabaseSync(path, { readOnly: true, timeout: 500 });
    try {
      db.exec('BEGIN');
      const sessions = db.prepare(`SELECT id FROM sessions WHERE source='kanban' AND cwd=? AND started_at>=? AND started_at${upper}? LIMIT 2`)
        .all(cwd, start, boundary);
      if (sessions.length !== 1 || typeof sessions[0].id !== 'string') return empty('unknown');
      const id = sessions[0].id;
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
    } finally { db.close(); }
  } catch { return empty('unavailable'); }
}
