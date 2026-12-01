/// <reference types="vite/client" />
import { assert, expect, it, vi } from 'vitest';
import type { AssistantDraftScope } from '../../src/app/assistant-drafts';
import type { Plan } from '../../src/core/plan';
import { canonicalJson, isUuid, MODEL_VERSION } from '../../src/core/records';
import type { ReadSnapshot } from '../../src/platform/facade';
import { checkCompatibility } from '../../src/platform/sp-facade';
import {
  at,
  closed,
  fact,
  factKey,
  fixture,
  krKey,
  observe,
  otherKr,
  submit,
  uuid,
  value,
} from './kr-values-fixture';

type Scope = AssistantDraftScope & { readonly lineId: string };
type Entries = ReadSnapshot['entries'];
type JournalWrite = Pick<Plan['writes'][number], 'key' | 'value'>;
type Unapproved = 'rejected' | 'deferred';
type Decision =
  | { readonly status: 'approved'; readonly approvedValue: string }
  | { readonly status: Unapproved };

interface Ports {
  getVerifiedScope(): Scope | undefined;
  readOwnerTurn(
    turnId: string,
  ): Promise<
    { readonly scope: Scope; readonly text: string; readonly krEntries: Entries } | undefined
  >;
  readSnapshot(): Promise<ReadSnapshot>;
  readJournal(lineId: string): Promise<Entries>;
  // Insert once by key. An identical retry is harmless and another value is refused.
  appendJournal(lineId: string, write: JournalWrite): Promise<boolean>;
  now(): number;
  newId(): string;
}

interface AssistantKrCoordinator {
  registerOffered(scope: Scope, offer: unknown): Promise<string | undefined>;
  prepareApproval(
    scope: Scope,
    proposalId: string,
    approvedValue: string,
  ): Promise<string | undefined>;
  approve(scope: Scope, preview: string): Promise<boolean>;
  decide(scope: Scope, proposalId: string, decision: Unapproved): Promise<boolean>;
  readHistory(scope: Scope): Promise<
    readonly {
      readonly proposalId: string;
      readonly offered: { readonly value: number };
      readonly decision?: Decision;
    }[]
  >;
}

const app = import.meta.glob<{
  createAssistantKrCoordinator: (ports: Ports) => AssistantKrCoordinator;
}>('../../src/app/assistant-kr-proposals.ts', { eager: true });
const core = import.meta.glob<{
  decodeAssistantKrRecord?: (key: string, bytes: string) => unknown;
}>('../../src/core/records.ts', { eager: true });

const scope = { lineId: 'owner-line', profileId: 'owner-profile', generation: 7 };
const text = '🧪 Замер: 12.5; повтор: 12.5; контроль: 18';
const start = text.indexOf('12.5');
const repeat = text.lastIndexOf('12.5');
const otherQuote = { start: repeat, end: repeat + '12.5'.length };
const changedKr = canonicalJson({ ...JSON.parse(closed), closureReason: 'Другой снимок' });
const offer = {
  turnId: uuid(30),
  krRef: krKey,
  quoteRef: { start, end: start + '12.5'.length },
  value: 12.5,
  agent: { providerId: 'test-provider', model: 'test-model' },
  offeredAtUtc: new Date(at).toISOString(),
};
const ownerTurn = { scope, text, krEntries: { [krKey]: closed } };

function harness() {
  const entries = {
    [krKey]: closed,
    [otherKr]: canonicalJson({ ...JSON.parse(closed), ver: uuid(12) }),
  };
  const turns = new Map<string, NonNullable<Awaited<ReturnType<Ports['readOwnerTurn']>>>>([
    [offer.turnId, ownerTurn],
  ]);
  const journal = new Map<string, Map<string, string>>();
  let nextId = 100;
  let currentScope: Scope | undefined = scope;
  const ports: Ports = {
    getVerifiedScope: () => currentScope,
    readOwnerTurn: (turnId) => Promise.resolve(turns.get(turnId)),
    readSnapshot: () => Promise.resolve({ entries: { ...entries } }),
    readJournal: (lineId) => Promise.resolve(Object.fromEntries(journal.get(lineId) ?? [])),
    appendJournal(lineId, { key, value }) {
      const line = journal.get(lineId) ?? new Map<string, string>();
      const current = line.get(key);
      if (current !== undefined) return Promise.resolve(current === value);
      line.set(key, value);
      journal.set(lineId, line);
      return Promise.resolve(true);
    },
    now: () => at + 1000,
    newId: () => uuid(nextId++),
  };
  return {
    entries,
    turns,
    ports,
    setScope(next: Scope | undefined) {
      currentScope = next;
    },
    open() {
      const create = app['../../src/app/assistant-kr-proposals.ts']?.createAssistantKrCoordinator;
      assert(typeof create === 'function', 'Missing App API: createAssistantKrCoordinator');
      return create(ports);
    },
  };
}

it('keeps the first canonical offered bytes and reuses their ID across an exact replay', async () => {
  const f = harness();
  f.turns.set(offer.turnId, { ...ownerTurn, krEntries: { ...f.entries } });
  const first = await f.open().registerOffered(scope, offer);
  assert(isUuid(first));
  const offeredKey = `assistant-offered:${first}`;
  const initialJournal = await f.ports.readJournal(scope.lineId);
  expect(Object.keys(initialJournal)).toEqual([offeredKey]);
  const record = JSON.parse(initialJournal[offeredKey]!);
  expect(record).toEqual({
    kind: 'offered',
    v: MODEL_VERSION,
    ver: expect.any(String),
    at,
    proposalId: first,
    lineId: scope.lineId,
    turnId: offer.turnId,
    krRef: krKey,
    quoteRef: offer.quoteRef,
    value: 12.5,
    agent: offer.agent,
  });
  expect(isUuid(record.ver)).toBe(true);
  expect(initialJournal[offeredKey]).toBe(canonicalJson(record));

  f.ports.now = () => at + 2000;
  const reopened = f.open();
  const later = { ...offer, offeredAtUtc: new Date(at + 3000).toISOString() };
  expect(await reopened.registerOffered(scope, later)).toBe(first);
  expect(await reopened.registerOffered(scope, { ...later, value: 18 })).toBeUndefined();
  expect(await f.ports.readJournal(scope.lineId)).toEqual(initialJournal);

  const byQuote = await reopened.registerOffered(scope, { ...offer, quoteRef: otherQuote });
  const byKr = await reopened.registerOffered(scope, { ...offer, krRef: otherKr });
  assert(isUuid(byQuote) && isUuid(byKr));
  expect(new Set([first, byQuote, byKr]).size).toBe(3);
  expect(new Set(Object.keys(await f.ports.readJournal(scope.lineId)))).toEqual(
    new Set([first, byQuote, byKr].map((id) => `assistant-offered:${id}`)),
  );

  const nextLine = { ...scope, lineId: 'second-line' };
  f.setScope(nextLine);
  f.turns.set(offer.turnId, { ...ownerTurn, scope: nextLine });
  const inNextLine = await reopened.registerOffered(nextLine, offer);
  assert(isUuid(inNextLine));
  expect(inNextLine).not.toBe(first);
});

it('requires a current owner turn, a whole current KR and a value from the exact selected fragment', async () => {
  const f = harness();
  const coordinator = f.open();
  for (const invalid of [
    { ...offer, krRef: `objective:${uuid(3)}` },
    { ...offer, krRef: `kr:${uuid(99)}` },
    { ...offer, krRef: otherKr },
    { ...offer, turnId: uuid(31) },
    { ...offer, kind: 'replace-kr-value' },
    { ...offer, value: 'Свободный текст модели' },
    { ...offer, value: 18 },
    { ...offer, value: 12, quoteRef: { start, end: start + 2 } },
  ]) {
    expect(await coordinator.registerOffered(scope, invalid)).toBeUndefined();
  }
  const nextGeneration = { ...scope, generation: scope.generation + 1 };
  f.setScope(nextGeneration);
  expect(await coordinator.registerOffered(scope, offer)).toBeUndefined();
  expect(await coordinator.registerOffered(nextGeneration, offer)).toBeUndefined();
  f.setScope(undefined);
  expect(await coordinator.registerOffered(scope, offer)).toBeUndefined();
  f.setScope(scope);
  f.entries[krKey] = changedKr;
  expect(await coordinator.registerOffered(scope, offer)).toBeUndefined();
  expect(await f.ports.readJournal(scope.lineId)).toEqual({});
  f.entries[krKey] = closed;
  expect(await coordinator.registerOffered(scope, offer)).toEqual(expect.any(String));
});

it('decodes an offered record with a closed shape and a finite numeric value', () => {
  const decode = core['../../src/core/records.ts']?.decodeAssistantKrRecord;
  assert(typeof decode === 'function', 'Missing Core API: decodeAssistantKrRecord');
  const proposalId = uuid(100);
  const key = `assistant-offered:${proposalId}`;
  const stored = {
    kind: 'offered',
    v: MODEL_VERSION,
    ver: uuid(101),
    at,
    proposalId,
    lineId: scope.lineId,
    turnId: offer.turnId,
    krRef: krKey,
    quoteRef: offer.quoteRef,
    value: offer.value,
    agent: offer.agent,
  };
  expect(decode(key, canonicalJson(stored))).toEqual({ ok: true, value: stored });
  for (const invalid of [
    canonicalJson({ ...stored, value: '12.5' }),
    canonicalJson(stored).replace('"value":12.5', '"value":1e999'),
    canonicalJson({ ...stored, response: text }),
    canonicalJson({ ...stored, quoteRef: { ...stored.quoteRef, text } }),
    canonicalJson({ ...stored, quoteRef: { start, end: start } }),
  ]) {
    expect(decode(key, invalid)).toMatchObject({ ok: false });
  }
});

it('reads original and edited values, refusal, deferral and an excluded open item after the turn closes', async () => {
  const f = harness();
  const coordinator = f.open();
  const approved = await coordinator.registerOffered(scope, offer);
  const rejected = await coordinator.registerOffered(scope, {
    ...offer,
    quoteRef: otherQuote,
  });
  const extraTurns = [uuid(31), uuid(32)];
  for (const turnId of extraTurns) f.turns.set(turnId, ownerTurn);
  const [deferred, excluded] = await Promise.all(
    extraTurns.map((turnId) => coordinator.registerOffered(scope, { ...offer, turnId })),
  );
  assert(approved && rejected && deferred && excluded);

  const preview = await coordinator.prepareApproval(scope, approved, '14.75');
  assert(preview);
  const offered = await f.ports.readJournal(scope.lineId);
  expect(Object.keys(offered)).toHaveLength(4);
  f.entries[krKey] = changedKr;
  expect(await coordinator.approve(scope, preview)).toBe(false);
  expect(await f.ports.readJournal(scope.lineId)).toEqual(offered);
  f.entries[krKey] = closed;
  const currentPreview = await coordinator.prepareApproval(scope, approved, '14.75');
  assert(currentPreview);
  expect(await coordinator.approve(scope, currentPreview)).toBe(true);
  expect(await coordinator.decide(scope, rejected, 'rejected')).toBe(true);
  expect(await coordinator.decide(scope, deferred, 'deferred')).toBe(true);
  expect(await coordinator.prepareApproval(scope, deferred, '12.5')).toEqual(expect.any(String));
  f.turns.clear();

  const history = await f.open().readHistory(scope);
  expect(history).toHaveLength(4);
  expect(history).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        proposalId: approved,
        offered: expect.objectContaining({ value: 12.5 }),
        decision: expect.objectContaining({ status: 'approved', approvedValue: '14.75' }),
      }),
      expect.objectContaining({
        proposalId: rejected,
        offered: expect.objectContaining({ value: 12.5 }),
        decision: expect.objectContaining({ status: 'rejected' }),
      }),
      expect.objectContaining({
        proposalId: deferred,
        decision: expect.objectContaining({ status: 'deferred' }),
      }),
    ]),
  );
  const stillOpen = history.find(({ proposalId }) => proposalId === excluded);
  expect(stillOpen).toBeDefined();
  expect(stillOpen).not.toHaveProperty('decision');
  const journal = await f.ports.readJournal(scope.lineId);
  const decisions = Object.entries(journal).filter(([key]) =>
    key.startsWith('assistant-decision:'),
  );
  expect(Object.keys(journal)).toHaveLength(7);
  expect(decisions).toHaveLength(3);
  for (const [key, bytes] of Object.entries(offered)) expect(journal[key]).toBe(bytes);
  expect(decisions.map(([, bytes]) => JSON.parse(bytes))).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: 'decision',
        proposalId: approved,
        status: 'approved',
        approvedValue: '14.75',
      }),
      expect.objectContaining({ kind: 'decision', proposalId: rejected, status: 'rejected' }),
      expect.objectContaining({ kind: 'decision', proposalId: deferred, status: 'deferred' }),
    ]),
  );
  expect((await f.ports.readSnapshot()).entries[krKey]).toBe(closed);
});

it('keeps the manual editor writable with a damaged journal and an orphan protected fact', async () => {
  vi.resetModules();
  vi.useFakeTimers({ now: at });
  try {
    const manualKey = factKey(20);
    const manual = fact('9');
    const protectedKey = `assistant-kr-value:${uuid(21)}`;
    const protectedFact = canonicalJson({
      ...JSON.parse(fact('77', krKey, uuid(21))),
      kind: 'assistant-kr-value',
      proposalId: uuid(22),
      outcomeKey: `assistant-outcome:${uuid(23)}`,
    });
    const f = await fixture({
      [manualKey]: manual,
      [protectedKey]: protectedFact,
      [`assistant-offered:${uuid(24)}`]: '{',
    });
    expect((await checkCompatibility()).readOnlyReason).toBeUndefined();
    const editor = await f.open();
    expect(editor.view().measurements.map(({ value }) => value)).toEqual(['9']);
    await submit(f, editor);
    const write = await observe(f, editor);
    expect(write.value).toBe(fact(value, krKey, write.ver));
    const current = await f.facade.read();
    expect(current.entries[manualKey]).toBe(manual);
    expect(current.entries[krKey]).toBe(closed);
    expect(editor.view().measurements.map(({ value }) => value)).toEqual(['9', value]);
    expect(await f.host.api.loadSyncedData(protectedKey)).toBe(protectedFact);
    editor.close();
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
