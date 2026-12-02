import { expect, it } from 'vitest';
import { isManualIntent } from '../../src/app/weekly-task-command';
import type { WeeklyIntentRequest } from '../../src/platform/weekly-task-api';

const reasonFields = {
  version: 1,
  kind: 'setReturnReason',
  taskId: 'check-list',
  requestId: 'owner-request',
  expectedToken: 'current-lifecycle',
  reason: 'Поставку перенесли на четверг',
} as const;
const returnReason = {
  ...reasonFields,
  assignmentId: 'returned-assignment',
} as const satisfies WeeklyIntentRequest['intent'];

it('recognizes the return-reason command for the dated assignment', () => {
  expect(isManualIntent(returnReason, returnReason.taskId)).toBe(true);
});

it('rejects a return reason without a nonempty assignment and text', () => {
  for (const intent of [
    reasonFields,
    { ...returnReason, assignmentId: '' },
    { ...returnReason, assignmentId: 7 },
    { ...returnReason, reason: ' \n\t ' },
  ]) {
    expect(isManualIntent(intent, returnReason.taskId)).toBe(false);
  }
  expect(isManualIntent(returnReason, 'another-task')).toBe(false);
});

it.each(['unplan', 'cancel'] as const)('still recognizes an ordinary %s reason', (kind) => {
  const intent = {
    version: 1,
    kind,
    taskId: 'check-list',
    requestId: 'owner-request',
    expectedToken: 'current-lifecycle',
    reason: 'Срок поставки изменился',
  } as const satisfies WeeklyIntentRequest['intent'];
  expect(isManualIntent(intent, intent.taskId)).toBe(true);
  expect(isManualIntent({ ...intent, reason: '   ' }, intent.taskId)).toBe(false);
});
