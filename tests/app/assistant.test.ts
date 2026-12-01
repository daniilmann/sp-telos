/// <reference types="vite/client" />
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDraftStore, type DraftStore } from '../../src/platform/draft-store';
import { createDeferred } from '../fakes/fake-facade';
import { at, enter, fixture, krKey, otherKr, tick, uuid, value } from './kr-values-fixture';

interface AssistantHost {
  readonly openAssistant?: (krRef?: string) => Promise<boolean>;
}

type RequestAssistant = (
  host: AssistantHost,
  selectedKrRef: string | undefined,
  availableKrRefs: ReadonlySet<string>,
) => Promise<boolean>;

interface Scope {
  readonly profileId: string;
  readonly generation: number;
}

interface OwnerInput {
  readonly text: string;
  readonly krRef?: string;
}

interface DraftPorts {
  readonly drafts: DraftStore;
  readonly now: () => number;
  readonly getVerifiedScope: () => Scope | undefined;
  readonly verifyOwnerInput: (scope: Scope, input: OwnerInput) => Promise<boolean>;
}

interface AssistantDrafts {
  save(scope: Scope, input: unknown): Promise<boolean>;
  read(scope: Scope, krRef?: string): Promise<OwnerInput | undefined>;
  clearAfterWipe(scope: Scope): Promise<boolean>;
}

// Vite collects both contracts when one or both production modules are still missing.
const entryModule = import.meta.glob<{ requestAssistant: RequestAssistant }>(
  '../../src/app/assistant-entry.ts',
  { eager: true },
);
const draftModule = import.meta.glob<{
  createAssistantDrafts: (ports: DraftPorts) => AssistantDrafts;
}>('../../src/app/assistant-drafts.ts', { eager: true });

function requestAssistant(...args: Parameters<RequestAssistant>) {
  const command = entryModule['../../src/app/assistant-entry.ts']?.requestAssistant;
  assert(typeof command === 'function', 'Missing App command: requestAssistant');
  return command(...args);
}

function createAssistantDrafts(ports: DraftPorts) {
  const create = draftModule['../../src/app/assistant-drafts.ts']?.createAssistantDrafts;
  assert(typeof create === 'function', 'Missing DraftStore adapter: createAssistantDrafts');
  return create(ports);
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ now: at });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('App assistant entry', () => {
  const availableKrRefs = new Set([krKey, otherKr]);

  it('uses the same host request from the panel, the selected KR, and after clearing the KR', async () => {
    const openAssistant = vi
      .fn<NonNullable<AssistantHost['openAssistant']>>()
      .mockResolvedValue(true);
    const host = { openAssistant };

    expect(await requestAssistant(host, undefined, availableKrRefs)).toBe(true);
    expect(await requestAssistant(host, krKey, availableKrRefs)).toBe(true);
    expect(await requestAssistant(host, otherKr, availableKrRefs)).toBe(true);
    expect(await requestAssistant(host, undefined, availableKrRefs)).toBe(true);
    expect(openAssistant.mock.calls).toEqual([[], [krKey], [otherKr], []]);
  });

  it.each([`objective:${uuid(3)}`, `kr:${uuid(800)}`])(
    'does not forward a non-KR or unavailable reference (%s)',
    async (selection) => {
      const openAssistant = vi
        .fn<NonNullable<AssistantHost['openAssistant']>>()
        .mockResolvedValue(true);
      expect(await requestAssistant({ openAssistant }, selection, availableKrRefs)).toBe(false);
      expect(openAssistant).not.toHaveBeenCalled();
    },
  );

  it.each(['missing', 'refused', 'rejected'] as const)(
    'leaves the regular measurement editor usable when the host request is %s',
    async (outcome) => {
      const f = await fixture();
      const openAssistant = vi.fn<NonNullable<AssistantHost['openAssistant']>>();
      if (outcome === 'rejected') openAssistant.mockRejectedValue(new Error('Host closed'));
      else openAssistant.mockResolvedValue(false);
      const host = Object.assign(f.host.api, outcome === 'missing' ? {} : { openAssistant });

      expect(await requestAssistant(host, krKey, availableKrRefs)).toBe(false);
      const editor = await f.open(krKey);
      const key = await enter(f, editor);
      expect(editor.view()).toMatchObject({ key: krKey, value, ready: true });
      expect(f.local.disk(key)?.fields).toMatchObject({ krKey, value });
      expect(openAssistant.mock.calls).toEqual(outcome === 'missing' ? [] : [[krKey]]);
      expect(f.facade.apply).not.toHaveBeenCalled();
    },
  );
});

const scope = { profileId: 'owner-profile', generation: 7 };
const anotherProfile = { ...scope, profileId: 'another-profile' };
const nextGeneration = { ...scope, generation: scope.generation + 1 };
const ownerInput = { text: 'Измерил три недели подряд 🔹', krRef: krKey };
const latestInput = { text: 'Уточнение владельца: четыре недели', krRef: krKey };
const uncheckedKr = `kr:${uuid(801)}`;
const modelText = 'Синтетический ответ модели';

async function draftFixture() {
  const f = await fixture();
  let activeScope = scope;
  const verifyOwnerInput = vi.fn<DraftPorts['verifyOwnerInput']>((_scope, input) =>
    Promise.resolve(input.krRef !== uncheckedKr && input.text !== modelText),
  );
  const connect = (drafts: DraftStore) =>
    createAssistantDrafts({
      drafts,
      getVerifiedScope: () => activeScope,
      verifyOwnerInput,
      now: Date.now,
    });
  const assistant = connect(f.local.drafts());

  function restartAssistant() {
    f.db.restart();
    return connect(createDraftStore(f.db.factory));
  }

  return {
    ...f,
    assistant,
    restartAssistant,
    verifyOwnerInput,
    changeScope: (next: Scope) => {
      activeScope = next;
    },
  };
}

async function saveOwnerInput(f: Awaited<ReturnType<typeof draftFixture>>, input = ownerInput) {
  const saved = f.assistant.save(scope, input);
  await f.local.finish(saved);
  expect(await saved).toBe(true);
}

describe('assistant drafts through DraftStore', () => {
  it('acknowledges the owner draft on transaction completion and restores its exact fields for the same KR', async () => {
    const f = await draftFixture();
    const confirmed = vi.fn<(saved: boolean) => void>();
    void f.assistant.save(scope, ownerInput).then(confirmed);
    await tick();
    const pending = f.db.mutations.filter(({ finished }) => !finished);
    expect(pending).toHaveLength(1);
    const write = pending[0]!;
    write.succeedRequest();
    await tick();
    expect(confirmed).not.toHaveBeenCalled();
    expect(f.local.rows().size).toBe(0);

    write.complete();
    await tick();
    expect(confirmed).toHaveBeenCalledExactlyOnceWith(true);
    expect(f.verifyOwnerInput).toHaveBeenCalledWith(scope, ownerInput);
    const stored = [...f.local.rows().values()];
    expect(stored).toEqual([{ fields: ownerInput, baseVer: expect.any(String), at }]);

    const reopened = f.restartAssistant();
    expect(await reopened.read(scope, krKey)).toEqual(ownerInput);
    expect(await reopened.read(scope, otherKr)).toBeUndefined();
  });

  it.each([
    ['history', { ...ownerInput, historyTurnIds: ['synthetic-turn'] }],
    ['model response', { ...ownerInput, response: { observations: ['synthetic reply'] } }],
    ['unverified source', { ...ownerInput, krRef: uncheckedKr }],
    ['incomplete input', { krRef: krKey }],
  ])('does not persist %s', async (_case, input) => {
    const f = await draftFixture();
    await saveOwnerInput(f);
    const prior = new Map(f.local.rows());
    const denied = f.assistant.save(scope, input);
    await f.local.finish(denied);

    expect(await denied).toBe(false);
    expect(f.local.rows()).toEqual(prior);
    expect(await f.restartAssistant().read(scope, krKey)).toEqual(ownerInput);
  });

  it.each([anotherProfile, nextGeneration])(
    'isolates reads and writes across scope %o',
    async (foreign) => {
      const f = await draftFixture();
      await saveOwnerInput(f);
      const prior = new Map(f.local.rows());

      const denied = f.assistant.save(foreign, latestInput);
      await f.local.finish(denied);
      expect(await denied).toBe(false);
      expect(await f.assistant.read(foreign, krKey)).toBeUndefined();
      expect(f.local.rows()).toEqual(prior);

      f.changeScope(foreign);
      const reopened = f.restartAssistant();
      expect(await reopened.read(scope, krKey)).toBeUndefined();
      expect(await reopened.read(foreign, krKey)).toBeUndefined();
    },
  );

  it('ignores an incomplete stored row on re-open', async () => {
    const f = await draftFixture();
    await saveOwnerInput(f);
    const { keys } = await f.local.drafts().list();
    expect(keys).toHaveLength(1);
    const key = keys[0]!;
    const { value: saved } = await f.local.drafts().read(key);
    assert(saved);
    f.local.drafts().write(key, { ...saved, fields: { krRef: krKey } });
    await f.local.finish();

    expect(await f.restartAssistant().read(scope, krKey)).toBeUndefined();
  });

  it('clears the assistant draft after a confirmed wipe and leaves the manual draft under its own lifecycle', async () => {
    const f = await draftFixture();
    await saveOwnerInput(f);
    const editor = await f.open(krKey);
    const manualKey = await enter(f, editor);
    const manualDraft = f.local.disk(manualKey);
    assert(manualDraft);
    editor.close();

    const wiped = f.assistant.clearAfterWipe(scope);
    await f.local.finish(wiped);
    expect(await wiped).toBe(true);
    const reopened = f.restartAssistant();
    expect(await reopened.read(scope, krKey)).toBeUndefined();
    expect(f.local.rows()).toEqual(new Map([[manualKey, manualDraft]]));
  });

  it('keeps the newer committed input when older verification and a model reply arrive late', async () => {
    const f = await draftFixture();
    const started = createDeferred();
    const release = createDeferred();
    f.verifyOwnerInput.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return true;
    });
    const older = f.assistant.save(scope, ownerInput);
    expect(await Promise.race([started.promise.then(() => 'waiting'), older])).toBe('waiting');

    await tick(1);
    await saveOwnerInput(f, latestInput);
    const latestRows = new Map(f.local.rows());
    release.resolve();
    await f.local.finish(older);
    expect(await older).toBe(false);

    const reply = f.assistant.save(scope, { text: modelText, krRef: krKey });
    await f.local.finish(reply);
    expect(await reply).toBe(false);
    expect(f.local.rows()).toEqual(latestRows);
    expect(await f.restartAssistant().read(scope, krKey)).toEqual(latestInput);
  });
});
