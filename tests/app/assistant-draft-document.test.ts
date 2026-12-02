import { afterEach, assert, beforeEach, expect, it, vi } from 'vitest';
import type {
  AssistantDraftDocumentPort,
  AssistantDraftResponse,
} from '../../src/app/assistant-drafts';
import { incompleteKrProjection } from '../../src/core/assistant-kr-projection';
import { createDraftStore } from '../../src/platform/draft-store';
import { createFakeDraftDatabase } from '../fakes/fake-draft-database';

const databaseName = 'sp-telos-drafts';
const scope = { profileId: 'owner', generation: 7 };
const draftKey = `assistant-draft:${scope.profileId}`;
const input = {
  text: 'Уточнить срок по КР ✓',
  krRef: 'kr:00000000-0000-4000-8000-000000000003',
};
const at = Date.UTC(2026, 11, 1);
const read = { operation: 'read', scope, krRef: input.krRef } as const;
const save = { operation: 'save', scope, input } as const;

function fixture() {
  const database = createFakeDraftDatabase();
  vi.stubGlobal('indexedDB', database.factory);

  async function openDocument() {
    vi.resetModules();
    const connect = vi.fn<AssistantDraftDocumentPort['connect']>();
    vi.stubGlobal('window', { telosAssistantDrafts: { connect } });
    await import('../../src/app/assistant-drafts');
    expect(connect).toHaveBeenCalledTimes(1);
    const handle = connect.mock.calls[0]?.[0];
    assert(handle);
    return handle;
  }

  async function commitMutation() {
    await vi.advanceTimersByTimeAsync(0);
    const pending = database.mutations.filter((transaction) => !transaction.finished);
    expect(pending).toHaveLength(1);
    const [transaction] = pending;
    assert(transaction);
    transaction.succeedRequest();
    transaction.complete();
  }

  const rows = () => database.committedRows(databaseName);
  return { database, openDocument, commitMutation, rows };
}

function expectReadWithoutInput(response: AssistantDraftResponse): void {
  expect.soft(response).toStrictEqual({ status: expect.stringMatching(/^(missing|failed)$/) });
}

beforeEach(() => vi.useFakeTimers({ now: at }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.resetModules();
});

it('reports a missing assistant draft after a successful read of an empty database', async () => {
  const f = fixture();
  const document = await f.openDocument();

  const response = await document(read);

  expect(f.database.openNames).toEqual([databaseName]);
  expect(f.rows().size).toBe(0);
  expect(response).toStrictEqual({ status: 'missing' });
});

it('returns a serializable empty M7 projection when the document has no KR host', async () => {
  const document = await fixture().openDocument();
  const response = await document({
    operation: 'kr-read-history',
    scope: { ...scope, lineId: 'line' },
  });
  expect(structuredClone(response)).toEqual({ revision: null, projection: incompleteKrProjection });
});

it('reports an IndexedDB read failure and restores the same committed input after recovery', async () => {
  const f = fixture();
  const firstDocument = await f.openDocument();
  const saved = firstDocument(save);
  await f.commitMutation();
  expect(await saved).toBe(true);
  const committed = new Map([[draftKey, { fields: input, baseVer: '7', at }]]);
  expect(f.rows()).toStrictEqual(committed);

  f.database.restart();
  const reopened = await f.openDocument();
  f.database.failNextOpen();
  const failed = await reopened(read);
  expect(f.rows()).toStrictEqual(committed);
  const recovered = await reopened(read);

  expect(f.database.openNames).toEqual([databaseName, databaseName, databaseName]);
  expect(f.rows()).toStrictEqual(committed);
  expect.soft(failed).toStrictEqual({ status: 'failed' });
  expect(recovered).toStrictEqual({ status: 'found', input });
});

it('withholds a stored draft from a document bound to another profile', async () => {
  const f = fixture();
  const ownerDocument = await f.openDocument();
  const saved = ownerDocument(save);
  await f.commitMutation();
  expect(await saved).toBe(true);
  expect(f.rows()).toStrictEqual(new Map([[draftKey, { fields: input, baseVer: '7', at }]]));

  const otherDocument = await f.openDocument();
  await otherDocument({ ...read, scope: { ...scope, profileId: 'other' } });

  expectReadWithoutInput(await otherDocument(read));
});

it('withholds a stored row with fields outside the owner input contract', async () => {
  const f = fixture();
  const store = createDraftStore(f.database.factory);
  const invalid = { fields: { ...input, preview: 'Derived preview' }, baseVer: '7', at };
  store.write(draftKey, invalid);
  await f.commitMutation();
  expect(await store.flush()).toStrictEqual({ ok: true });
  expect(f.rows()).toStrictEqual(new Map([[draftKey, invalid]]));

  const document = await f.openDocument();
  expectReadWithoutInput(await document(read));
});

it('clears only retired generations when the next scope opens a fresh document', async () => {
  const f = fixture();
  const oldDocument = await f.openDocument();
  const saved = oldDocument(save);
  await f.commitMutation();
  expect(await saved).toBe(true);
  const retired = new Map([[draftKey, { fields: input, baseVer: '7', at }]]);
  expect(f.rows()).toStrictEqual(retired);

  const nextScope = { ...scope, generation: 8 };
  const wipe = { operation: 'clear-after-wipe', scope: nextScope, throughGeneration: 7 } as const;
  const nextInput = { ...input, text: 'Новый ввод после очистки' };
  const nextSave = { ...save, scope: nextScope, input: nextInput };
  expect(await oldDocument(wipe)).toBe(false);
  expect(await oldDocument(nextSave)).toBe(false);
  expect(f.rows()).toStrictEqual(retired);

  f.database.restart();
  const freshDocument = await f.openDocument();
  const cleared = freshDocument(wipe);
  await f.commitMutation();
  expect(await cleared).toBe(true);
  expect(f.rows().size).toBe(0);

  const savedNext = freshDocument(nextSave);
  await f.commitMutation();
  expect(await savedNext).toBe(true);
  expect(await freshDocument(wipe)).toBe(true);
  expect(f.rows()).toStrictEqual(new Map([[draftKey, { fields: nextInput, baseVer: '8', at }]]));
  expectReadWithoutInput(await freshDocument(read));
  expect(await freshDocument({ ...read, scope: nextScope })).toStrictEqual({
    status: 'found',
    input: nextInput,
  });
});
