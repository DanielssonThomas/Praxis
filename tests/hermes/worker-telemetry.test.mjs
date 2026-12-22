import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readWorkerTelemetry } from '../../packages/hermes-runtime/dist/worker-telemetry.js';

const start = '2026-01-01T00:00:00.000Z';
const end = '2026-01-01T00:01:00.000Z';
const seconds = Date.parse(start) / 1000;
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'telemetry-'));
  const dir = join(home, 'profiles', 'worker'); mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'state.db'));
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, cwd TEXT, started_at REAL);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, timestamp REAL, tool_name TEXT, content TEXT, tool_calls TEXT);`);
  t.after(() => { db.close(); rmSync(home, { recursive: true, force: true }); });
  const input = { home, profile: 'worker', cwd: 'worktree', startedAt: start, endedAt: end, after: 0, limit: 2 };
  return { db, input };
}
function session(db, id = 'a', source = 'kanban', cwd = 'worktree', time = seconds + 1) {
  db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(id, source, cwd, time);
}
function message(db, id, sessionId, tool, time = seconds + id, role = 'tool') {
  db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?)').run(id, sessionId, role, time, tool, 'SECRET content path', 'SECRET arguments');
}

test('only a closed, uniquely bound worker session can supply measured tokens', async t => {
  const { db, input } = fixture(t);
  const { readClosedWorkerUsage } = await import('../../packages/hermes-runtime/dist/worker-telemetry.js');
  session(db);
  message(db, 2, 'a', 'terminal');
  assert.equal(readClosedWorkerUsage(input), undefined, 'legacy telemetry has no usage columns');
  db.exec(`ALTER TABLE sessions ADD COLUMN ended_at REAL;
    ALTER TABLE sessions ADD COLUMN input_tokens INTEGER DEFAULT 0;
    ALTER TABLE sessions ADD COLUMN output_tokens INTEGER DEFAULT 0;
    ALTER TABLE sessions ADD COLUMN api_call_count INTEGER DEFAULT 0;
    ALTER TABLE sessions ADD COLUMN cache_read_tokens INTEGER DEFAULT 7000;
    UPDATE sessions SET input_tokens=48, api_call_count=1`);
  assert.equal(readClosedWorkerUsage(input), undefined, 'open native session');
  db.exec('UPDATE sessions SET ended_at=' + (seconds + 360));
  assert.deepEqual(readClosedWorkerUsage(input), { inputTokens: 48, outputTokens: 0 });
  assert.equal(readClosedWorkerUsage({ ...input, endedAt: undefined }), undefined, 'open native run');
  assert.equal(readClosedWorkerUsage({ ...input, profile: '../worker' }), undefined);
  assert.equal(readClosedWorkerUsage({ ...input, cwd: 'another' }), undefined);
  for (const change of ['api_call_count=0', 'input_tokens=-1', 'input_tokens=NULL', 'output_tokens=2.5',
    'input_tokens=9007199254740992', 'input_tokens=0', 'ended_at=1', "source='cli'"]) {
    db.exec('UPDATE sessions SET ' + change);
    assert.equal(readClosedWorkerUsage(input), undefined, change);
    db.exec(`UPDATE sessions SET api_call_count=1, input_tokens=48, output_tokens=0, source='kanban', ended_at=${seconds + 360}`);
  }
  assert.equal(readWorkerTelemetry(input).events.length, 1);
  db.exec(`INSERT INTO sessions(id,source,cwd,started_at) VALUES ('b','kanban','worktree',${seconds + 60.5})`);
  assert.equal(readClosedWorkerUsage(input), undefined, 'second session during the terminal second');
  assert.deepEqual(readClosedWorkerUsage({ ...input, endedAt: new Date((seconds + 60.1) * 1000).toISOString() }),
    { inputTokens: 48, outputTokens: 0 });
});

test('Kanban metering requires a settled exact board attempt with no overlapping retry', async t => {
  const { db, input } = fixture(t);
  const { HermesKanban } = await import('@praxis/kanban');
  const board = new HermesKanban({ home: join(input.home, 'board'), runtimeHome: input.home, executable: 'fixture' });
  session(db);
  db.exec(`ALTER TABLE sessions ADD COLUMN ended_at REAL;
    ALTER TABLE sessions ADD COLUMN input_tokens INTEGER DEFAULT 45;
    ALTER TABLE sessions ADD COLUMN output_tokens INTEGER DEFAULT 2;
    ALTER TABLE sessions ADD COLUMN api_call_count INTEGER DEFAULT 1;
    UPDATE sessions SET ended_at=${seconds + 145}`);
  const scope = { key: 'one', taskId: 't_a', assignee: input.profile, path: input.cwd };
  const run = { runId: '1', startedAt: start, endedAt: end };
  const current = { workerSettled: true, taskId: scope.taskId, attempts: [run] };
  board.observePreparedWorktrees = ([observed]) => {
    assert.deepEqual(observed, scope);
    return new Map([[scope.key, current]]);
  };
  assert.deepEqual(board.workerUsage(scope, run), { inputTokens: 45, outputTokens: 2 });
  assert.equal(board.workerUsage(scope, { ...run, runId: '3' }), undefined);
  assert.equal(board.workerUsage(scope, { ...run, endedAt: start }), undefined);
  current.activeRunId = '2';
  assert.equal(board.workerUsage(scope, run), undefined);
  delete current.activeRunId;
  current.taskId = 't_wrong';
  assert.equal(board.workerUsage(scope, run), undefined);
  current.taskId = scope.taskId;
  current.workerSettled = false;
  assert.equal(board.workerUsage(scope, run), undefined);
  current.workerSettled = true;
  current.attempts.push({ runId: '2', startedAt: end, endedAt: end });
  assert.equal(board.workerUsage(scope, run), undefined);
});

test('scopes to a unique native session and time window; redacts tool names and data', t => {
  const { db, input } = fixture(t);
  session(db); session(db, 'b', 'cli'); session(db, 'c', 'kanban', 'other');
  message(db, 1, 'a', 'terminal'); message(db, 2, 'a', 'private SECRET path');
  message(db, 3, 'b', 'patch'); message(db, 4, 'c', 'write_file');
  message(db, 5, 'a', 'patch', seconds + 61); message(db, 6, 'a', 'patch', seconds + 6, 'assistant');
  const result = readWorkerTelemetry(input);
  assert.deepEqual(result, { status: 'observed', events: [
    { sequence: 1, at: '2026-01-01T00:00:01.000Z', tool: 'terminal', outcome: 'unknown' },
    { sequence: 2, at: '2026-01-01T00:00:02.000Z', tool: 'other', outcome: 'unknown' },
  ], more: false });
  assert.doesNotMatch(JSON.stringify(result), /SECRET|worktree|arguments/);
  session(db, 'd');
  assert.deepEqual(readWorkerTelemetry(input), { status: 'unknown', events: [], more: false });
});

test('whole-second settlement retains fractional completion and its cursor without the next second', t => {
  const { db, input } = fixture(t);
  session(db);
  message(db, 1, 'a', 'kanban_show', seconds + 2);
  message(db, 2, 'a', 'kanban_complete', seconds + 60.8641217);
  message(db, 3, 'a', 'terminal', seconds + 61);
  const page = readWorkerTelemetry(input);
  assert.deepEqual(page.events.map(e => e.sequence), [1, 2]);
  assert.deepEqual(page.events.map(e => e.tool), ['kanban_show', 'kanban_complete']);
  assert.equal(page.more, false);
  assert.deepEqual(readWorkerTelemetry({ ...input, after: 2 }), { status: 'observed', events: [], more: false });
  assert.equal(readWorkerTelemetry({ ...input, endedAt: new Date((seconds + 60.5) * 1000).toISOString() }).events.length, 1);
  session(db, 'retry', 'kanban', 'worktree', seconds + 60.9);
  assert.equal(readWorkerTelemetry(input).status, 'unknown');
});

test('paginates by actual message id and reports a missing cursor', t => {
  const { db, input } = fixture(t); session(db);
  message(db, 10, 'a', 'read_file'); message(db, 20, 'a', 'search_files'); message(db, 30, 'a', 'kanban_heartbeat');
  const first = readWorkerTelemetry(input);
  assert.equal(first.status, 'observed'); assert.equal(first.more, true);
  assert.deepEqual(first.events.map(e => e.sequence), [10, 20]);
  const next = readWorkerTelemetry({ ...input, after: 20 });
  assert.equal(next.more, false); assert.deepEqual(next.events.map(e => e.sequence), [30]);
  db.prepare('DELETE FROM messages WHERE id=20').run();
  assert.deepEqual(readWorkerTelemetry({ ...input, after: 20 }), { status: 'gap', events: [], more: false });
});

test('missing database, missing schema, invalid scope and no matching session fail closed', t => {
  const { db, input } = fixture(t);
  assert.equal(readWorkerTelemetry(input).status, 'unknown');
  assert.equal(readWorkerTelemetry({ ...input, profile: '../worker' }).status, 'unavailable');
  assert.equal(readWorkerTelemetry({ ...input, profile: 'missing' }).status, 'unavailable');
  db.exec('DROP TABLE messages'); session(db);
  assert.equal(readWorkerTelemetry(input).status, 'unavailable');
});

test('rejects redirected profile directory', t => {
  const { input } = fixture(t);
  try { symlinkSync(join(input.home, 'profiles', 'worker'), join(input.home, 'profiles', 'alias'), 'junction'); }
  catch { t.skip('directory symlinks unavailable'); return; }
  assert.equal(readWorkerTelemetry({ ...input, profile: 'alias' }).status, 'unavailable');
});
