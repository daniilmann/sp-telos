import type {
  JournalExecutorApiV1,
  JournalMessageContextV1,
  JournalProfileBindingV1,
} from '@super-productivity/plugin-api';
import { expect, vi } from 'vitest';
import type { Plan } from '../../src/core/plan';
import {
  canonicalJson,
  decodeRecord,
  JOURNAL_ENTRY_PREFIX,
  WIPE_KEY,
} from '../../src/core/records';
import { createFakeHost, goalWrite, manualPlan, versionOf } from './fake-facade';

export const entryKey = `${JOURNAL_ENTRY_PREFIX}40000000-0000-4000-8000-000000000001`;
export const profile = 'profile-generation-1' as JournalProfileBindingV1;
export const context: JournalMessageContextV1 = { journalBinding: profile };
export const goal = goalWrite(9, 50);
export const wipeVer = versionOf(goal);
export const wipe = canonicalJson({ v: 2, ver: wipeVer, at: 50 });

export function entry(id: number, link?: string, previous?: Plan['writes'][number]) {
  const ver = `40000000-0000-4000-8000-${String(id).padStart(12, '0')}`;
  return {
    key: entryKey,
    base: previous ? versionOf(previous) : 'absent',
    value: canonicalJson({
      v: 2,
      ver,
      at: id,
      createdAt: 10,
      kind: 'journal-entry',
      text: `Наблюдение ${String(id)}`,
      link,
    }),
  };
}

export const creation = entry(20);
export const journalCommand = (write = creation, expectedWipe = 'absent') =>
  ({ cmd: 'apply', plan: manualPlan(write), expectedWipe, forceSync: true }) as const;
export type JournalCommand = ReturnType<typeof journalCommand>;

export async function executor(
  entries: Record<string, string> = {},
  version = 1,
  includeV1 = true,
) {
  const host = createFakeHost({ entries });
  const captured = new Set<string>();
  const beforeCaptureEffect = vi.fn<() => void>();
  let activeBinding = profile;
  const validateJournalProfileBinding = vi.fn<
    JournalExecutorApiV1['validateJournalProfileBinding']
  >((binding) => Promise.resolve(version === 1 && binding === activeBinding));
  const captureJournalWrite = vi.fn<JournalExecutorApiV1['captureJournalWrite']>(
    (binding, request) => {
      if (binding !== activeBinding || version !== 1)
        return Promise.resolve({ state: 'rejected', code: 'profile-precondition' });
      const entries = host.committed().entries;
      const marker = entries[WIPE_KEY];
      const decoded = marker === undefined ? undefined : decodeRecord(WIPE_KEY, marker);
      const markerVersion = decoded?.ok ? decoded.value.ver : undefined;
      const observedWipe = marker === undefined ? 'absent' : markerVersion;
      if (request.expectedWipe !== observedWipe)
        return Promise.resolve({ state: 'rejected', code: 'capture-rejected' });
      const intent = JSON.stringify([
        binding,
        request.key,
        request.base,
        request.value,
        request.expectedWipe,
      ]);
      if (entries[request.key] === request.value) {
        return Promise.resolve(
          captured.has(intent) ? { state: 'committed', transferred: 0 } : { state: 'unknown' },
        );
      }
      beforeCaptureEffect();
      host.receiveSync(request.key, request.value);
      captured.add(intent);
      return Promise.resolve({ state: 'committed', transferred: 1 });
    },
  );
  const v1 = { validateJournalProfileBinding, captureJournalWrite };
  vi.stubGlobal('PluginAPI', { ...host.api, ...(includeV1 && v1) });
  await import('../../src/plugin');
  await host.ready();
  const submit = (command: JournalCommand & { paceEditing?: true }) =>
    host
      .deliver({ ...command, requestId: crypto.randomUUID() }, context)
      .catch((error: unknown) => error);
  return {
    ...host,
    ...v1,
    submit,
    beforeCaptureEffect,
    rotate: () => {
      activeBinding = 'profile-generation-2' as JournalProfileBindingV1;
    },
  };
}

export const rejected = (code: string) => ({ kind: 'rejected', code });
export const handoff = (write: Plan['writes'][number]) => ({
  kind: 'handoff',
  handoff: { transferred: 1, total: 1, writes: [write] },
});

export function expectNoWrite(host: Awaited<ReturnType<typeof executor>>) {
  expect(host.captureJournalWrite).not.toHaveBeenCalled();
  expect(host.api.persistDataSynced).not.toHaveBeenCalled();
  expect(host.api.triggerSync).not.toHaveBeenCalled();
}
