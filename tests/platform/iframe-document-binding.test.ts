import type { JournalProfileBindingV1 } from '@super-productivity/plugin-api';
import { afterEach, expect, it, vi } from 'vitest';
import { createGoalEditor } from '../../src/app/goal-editor';
import { applyPlan, buildPlan, EMPTY_STATE } from '../../src/core/plan';
import { canonicalJson } from '../../src/core/records';
import { createDraftStore } from '../../src/platform/draft-store';
import { createFakeDraftDatabase } from '../fakes/fake-draft-database';
import {
  createDeferred,
  createFakeHost,
  goalWrite,
  manualPlan,
  replyToPluginMessage,
  versionOf,
} from '../fakes/fake-facade';

const documentBinding = 'source-document';
const journalBinding = 'source-journal' as JournalProfileBindingV1;
const goal = goalWrite(1, 11);
const write = {
  key: 'journal-entry:40000000-0000-4000-8000-000000000001',
  base: 'absent',
  value: canonicalJson({
    v: 2,
    ver: '40000000-0000-4000-8000-000000000002',
    at: 20,
    createdAt: 20,
    kind: 'journal-entry',
    text: 'Наблюдение',
  }),
};
const journalCommand = { cmd: 'apply', plan: manualPlan(write), expectedWipe: 'absent' } as const;

type Wire = {
  readonly type: string;
  readonly messageId: string;
  readonly documentBinding?: string;
  readonly message: unknown;
};
type Reply = Awaited<ReturnType<typeof replyToPluginMessage>> & { documentBinding?: string };

function stampedDocument(binding: string | null) {
  return {
    documentElement: {
      getAttribute: (name: string) => (name === 'data-sp-save-document' ? binding : null),
    },
  };
}

async function openBridge(hasV1: boolean, stamp: string | null) {
  const host = createFakeHost(applyPlan(EMPTY_STATE, manualPlan(goal)));
  const capture = vi.fn<NonNullable<typeof PluginAPI.captureJournalWrite>>((_binding, request) => {
    host.receiveSync(request.key, request.value);
    return Promise.resolve({ state: 'committed', transferred: 1 });
  });
  const v1 = {
    getJournalProfileCapability: vi
      .fn<NonNullable<typeof PluginAPI.getJournalProfileCapability>>()
      .mockResolvedValue({ version: 1, state: 'ready', binding: journalBinding, sync: 'ready' }),
    validateJournalProfileBinding: vi.fn((binding: JournalProfileBindingV1) =>
      Promise.resolve(binding === journalBinding),
    ),
    captureJournalWrite: capture,
  };
  vi.stubGlobal('PluginAPI', { ...host.api, ...(hasV1 && v1) });
  await import('../../src/plugin');
  await host.ready();

  const document = stampedDocument(stamp);
  const frame = { isConnected: true, contentDocument: document };
  const deliveries: Promise<void>[] = [];
  let receive: (event: { source: object; data: Reply }) => void;
  const reply = vi.fn((data: Reply) => {
    receive({ source: parent, data });
  });
  const postMessage = vi.fn((wire: Wire) => {
    const binding = hasV1 ? wire.documentBinding : undefined;
    const context = binding ? { journalBinding } : undefined;
    deliveries.push(
      replyToPluginMessage(host, wire, context).then((answer) => {
        reply(binding ? { ...answer, documentBinding: binding } : answer);
      }),
    );
  });
  const parent = { postMessage };
  const iframeWindow = {
    document,
    frameElement: frame,
    parent,
    addEventListener: (_type: string, handler: typeof receive) => {
      receive = handler;
    },
  };
  vi.stubGlobal('window', iframeWindow);
  const transport = await import('../../src/platform/iframe-messaging');
  return {
    ...transport,
    host,
    capture,
    deliveries,
    postMessage,
    reply,
    navigateTo(binding: string) {
      const nextDocument = stampedDocument(binding);
      frame.contentDocument = nextDocument;
      iframeWindow.document = nextDocument;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it.each([
  ['V1 host', true, documentBinding, { documentBinding }],
  ['old host with a save-state stamp', false, documentBinding, {}],
  ['V1 host without a stamp', true, null, {}],
] as const)('delivers a goal save after the form closes (%s)', async (_title, v1, stamp, outer) => {
  const view = await openBridge(v1, stamp);
  const form = createGoalEditor({
    facade: view.createIframeFacade({}),
    drafts: createDraftStore(createFakeDraftDatabase().factory),
    now: Date.now,
    newId: () => crypto.randomUUID(),
  });
  await form.open(goal.key);
  expect(form.input({ action: 'edit', fields: { statement: 'Обновлённая цель' } })).toBe(true);
  const entered = createDeferred();
  const release = createDeferred();
  view.host.beforeHandoff.mockImplementationOnce(() => {
    entered.resolve();
    return release.promise;
  });

  const saved = form.save();
  try {
    await Promise.race([entered.promise, saved]);
    const [wire] = view.postMessage.mock.lastCall!;
    expect(wire).toEqual({
      type: 'PLUGIN_MESSAGE',
      messageId: wire.messageId,
      ...outer,
      message: {
        cmd: 'apply',
        requestId: wire.messageId,
        paceEditing: true,
        plan: expect.any(Object),
      },
    });
    expect(view.reply).not.toHaveBeenCalled();
    form.close();
    release.resolve();
    const [delivery] = view.deliveries;
    await view.host.commitAfter(delivery!);
    await saved;

    const committed = view.host.committed().entries[goal.key];
    expect(committed).toContain('Обновлённая цель');
    expect(view.reply).toHaveBeenCalledExactlyOnceWith({
      type: 'PLUGIN_MESSAGE_RESPONSE',
      messageId: wire.messageId,
      ...outer,
      result: {
        transferred: 1,
        total: 1,
        writes: [expect.objectContaining({ value: committed })],
      },
    });
    expect(form.view().key).toBe('');
  } finally {
    release.resolve();
  }
});

it('keeps the document stamp outside the journal command and returns the V1 handoff', async () => {
  vi.useFakeTimers();
  const view = await openBridge(true, documentBinding);
  const { requestId, outcome } = view.sendJournalApply(journalCommand);
  expect(view.postMessage).toHaveBeenCalledExactlyOnceWith(
    {
      type: 'PLUGIN_MESSAGE',
      messageId: requestId,
      documentBinding,
      message: { ...journalCommand, requestId },
    },
    '*',
  );
  await expect(outcome).resolves.toEqual({
    requestId,
    kind: 'handoff',
    handoff: { transferred: 1, total: 1, writes: [write] },
  });
  expect(view.host.deliver).toHaveBeenCalledExactlyOnceWith(
    { ...journalCommand, requestId },
    { journalBinding },
  );
  expect(view.capture).toHaveBeenCalledExactlyOnceWith(
    journalBinding,
    expect.objectContaining({ requestId, key: write.key, value: write.value }),
  );
});

it('delivers the reopened journal form’s edit and leaves the previous reply unapplied', async () => {
  vi.useFakeTimers();
  const view = await openBridge(true, documentBinding);
  const release = createDeferred();
  view.capture.mockImplementationOnce(async (_binding, request) => {
    await release.promise;
    view.host.receiveSync(request.key, request.value);
    return { state: 'committed', transferred: 1 };
  });
  const { requestId, outcome } = view.sendJournalApply(journalCommand);
  const complete = vi.fn();
  void outcome.then(complete);
  await vi.advanceTimersByTimeAsync(0);
  expect(view.capture).toHaveBeenCalledOnce();
  const reopenedBinding = 'next-document';
  view.navigateTo(reopenedBinding);
  release.resolve();
  await Promise.all(view.deliveries);
  expect(view.reply).toHaveBeenCalledExactlyOnceWith({
    type: 'PLUGIN_MESSAGE_RESPONSE',
    messageId: requestId,
    documentBinding,
    result: { kind: 'handoff', handoff: { transferred: 1, total: 1, writes: [write] } },
  });
  expect(complete).not.toHaveBeenCalled();
  expect(view.host.committed().entries[write.key]).toBe(write.value);

  const plan = buildPlan(
    'manual',
    [
      {
        key: write.key,
        base: versionOf(write),
        record: { kind: 'journal-entry', createdAt: 20, text: 'Уточнённое наблюдение' },
      },
    ],
    { at: 21, newId: () => '40000000-0000-4000-8000-000000000003' },
  );
  const reopened = view.sendJournalApply({ ...journalCommand, plan });
  expect(reopened.requestId).not.toBe(requestId);
  await Promise.all(view.deliveries);
  const handoff = { transferred: 1, total: 1, writes: plan.writes };
  expect(view.reply).toHaveBeenNthCalledWith(2, {
    type: 'PLUGIN_MESSAGE_RESPONSE',
    messageId: reopened.requestId,
    documentBinding: reopenedBinding,
    result: { kind: 'handoff', handoff },
  });
  expect(complete).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(30_000);
  await expect(outcome).resolves.toEqual({ requestId, kind: 'unknown' });
  await expect(reopened.outcome).resolves.toEqual({
    requestId: reopened.requestId,
    kind: 'handoff',
    handoff,
  });
  expect(view.host.committed().entries[write.key]).toBe(plan.writes[0]!.value);
});
