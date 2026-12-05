import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { providerFixture } from '../hermes-fixture.mjs';

const [action, root, target] = process.argv.slice(2);
if (action === 'workspace') {
  const database = new DatabaseSync(join(root, 'operations.sqlite'), { readOnly: true });
  try {
    const workspace = database.prepare(`SELECT registry.id,
      json_extract(registry.payload, '$.name') AS name, json_extract(registry.payload, '$.root') AS root
      FROM workspace_registry AS registry INNER JOIN workspace_selection AS selection ON registry.id=selection.workspace_id`).all();
    assert.equal(workspace.length, 1);
    assert.equal(workspace[0].name, 'Preview upgrade fixture');
    assert.ok(workspace[0].root);
    await writeFile(target, JSON.stringify(workspace[0], null, 2));
  } finally { database.close(); }
} else {
  assert.equal(action, 'host');
  const provider = await providerFixture(() => ({
    message: { role: 'assistant', content: 'Fixture model is ready.' },
  }));
  const key = randomUUID();
  await writeFile(join(root, 'config.yaml'), JSON.stringify({ model: { provider: 'custom', default: 'fake-model',
    base_url: provider.origin, api_key: '${FIXTURE_MODEL_KEY}' } }), { flag: 'wx' });
  await writeFile(join(root, '.env'), `FIXTURE_MODEL_KEY=${key}\n`, { flag: 'wx' });
  await writeFile(target, 'private loopback provider ready\n');
}
