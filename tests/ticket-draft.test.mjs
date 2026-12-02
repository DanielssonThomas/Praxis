import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ticketIntent, previewTicket } from '../apps/desktop/src/app/ui/ticket-intake/ticket-draft.model.ts';

test('Manager ticket intent does not consume questions or delegation', () => {
  assert.equal(ticketIntent('/ticket Fix rendering'), 'Fix rendering');
  assert.equal(ticketIntent('Please add dark mode'), 'Please add dark mode');
  for (const prompt of ['/init','Explain the fix','Delegate this to a worker','/plan Add dark mode','Fix PAX-26','Open ticket PAX-26','Update the current worker','Please retry the current task','Repair the ongoing run','Resume the worker','Inspect this session']) assert.equal(ticketIntent(prompt), undefined);
});
test('draft retains the explicit source, scoped facts and missing forecast inputs', () => {
  const text = 'Fix the header\nOwned paths: src/header.ts\nEvidence: keyboard test\nSee https://example.org/a';
  const draft = previewTicket(text, {workspace:'Workspace',project:'UI',base:'abc',conventions:['observed: use CSS']});
  assert.ok(draft.requirements.includes(text));
  for (const part of ['src/header.ts','keyboard test','abc','observed: use CSS','not approved','Unknown rate']) assert.ok(draft.requirements.includes(part));
});
