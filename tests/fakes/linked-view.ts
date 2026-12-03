import { PluginHooks, type PluginHookHandler } from '@super-productivity/plugin-api';
import type { ComponentProps, VNode } from 'preact';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import type { App } from '../../src/ui/App';
import type { WeeklyOverviewRead } from '../../src/app/weekly-task-overview';
import type { Command, CompatibilityQuery } from '../../src/app/commands';
import { createDraftStore, type Draft } from '../../src/platform/draft-store';
import type { ReadSnapshot } from '../../src/platform/facade';
import { createFakeDraftDatabase } from './fake-draft-database';
import {
  baseAppState,
  baseTag,
  createDeferred,
  createFakeHost,
  goalWrite,
  startLinkedHost,
  versionOf,
  type FakeHost,
} from './fake-facade';

type Properties = Record<string, unknown>;
type Node = VNode<Properties>;

// Capture the iframe's real root component and run its hooks under Vitest's clock.
// The application components, editor, message bridge and reader are all real.
const preact = vi.hoisted(() => {
  let cursor = 0;
  let effect: (() => (() => void) | undefined) | undefined;
  let state: unknown[] = [];
  const memo = new Map<number, { dependencies: readonly unknown[] | undefined; value: unknown }>();
  const writes = vi.fn<(index: number) => void>();
  return {
    writes,
    mount: vi.fn<(root: Node) => void>(),
    hooks: {
      useState(initial: unknown) {
        const index = cursor++;
        if (!(index in state))
          state[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
        const mounted = state;
        return [
          mounted[index],
          (value: unknown) => {
            writes(index);
            mounted[index] =
              typeof value === 'function'
                ? (value as (previous: unknown) => unknown)(mounted[index])
                : value;
          },
        ];
      },
      useEffect(callback: () => (() => void) | undefined) {
        effect ??= callback;
      },
      useMemo(factory: () => unknown, dependencies: readonly unknown[] | undefined) {
        const index = cursor++;
        const cached = memo.get(index);
        const previous = cached?.dependencies;
        if (
          previous &&
          dependencies &&
          previous.length === dependencies.length &&
          dependencies.every((dependency, i) => Object.is(dependency, previous[i]))
        )
          return cached.value;
        const value = factory();
        memo.set(index, { dependencies, value });
        return value;
      },
    },
    render() {
      cursor = 0;
      const root = this.mount.mock.lastCall![0];
      return Reflect.apply(root.type as (props: Properties) => Node, undefined, [root.props]);
    },
    runEffect: () => effect?.(),
    reset() {
      state = [];
      memo.clear();
      writes.mockClear();
      effect = undefined;
      this.mount.mockClear();
    },
  };
});
vi.mock('preact', async (original) => ({
  ...(await original<typeof import('preact')>()),
  render: preact.mount,
}));
vi.mock('preact/hooks', async (original) => ({
  ...(await original<typeof import('preact/hooks')>()),
  ...preact.hooks,
}));

function elements(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(elements);
  if (typeof value !== 'object' || value === null || !('type' in value)) return [];
  const item = value as Node;
  if (typeof item.type === 'function')
    return elements(Reflect.apply(item.type, undefined, [item.props]));
  return [item, ...elements(item.props.children)];
}

function ownText(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  return Array.isArray(value) ? value.map(ownText).join('') : '';
}

export const at = Date.UTC(2026, 10, 18, 9);
export const goal = goalWrite(1, 11);
export const statement = 'New local text';
export const local = { at, baseVer: versionOf(goal), fields: { action: 'edit', statement } };
const databaseName = 'sp-telos-drafts';
export const settle = () => vi.advanceTimersByTimeAsync(0);
let cleanup: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers({ now: at });
  vi.resetModules();
  preact.reset();
});
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

interface Options {
  denyHook?: PluginHooks;
  readWeeklyOverview?: () => Promise<WeeklyOverviewRead>;
  context?: { host: FakeHost; database: ReturnType<typeof createFakeDraftDatabase> };
}

class RawReadPromise extends Promise<ReadSnapshot> {}

export async function fixture(
  entries: Record<string, string>,
  draft?: Draft,
  beforeView?: (host: FakeHost) => void,
  options?: Options,
) {
  const host = options?.context?.host ?? createFakeHost({ entries });
  const hooks = new Map<PluginHooks, PluginHookHandler>();
  const api = {
    ...host.api,
    registerHook: vi.fn((hook: PluginHooks, listener: PluginHookHandler) => {
      if (hook === options?.denyHook) return Promise.reject(new Error('Hook registration denied'));
      hooks.set(hook, listener);
      return Promise.resolve();
    }),
  };
  await startLinkedHost(host, api);
  const database = options?.context?.database ?? createFakeDraftDatabase();
  const drafts = createDraftStore(database.factory);
  const commitInput = async () => {
    await settle();
    const pending = database.mutations.filter((tx) => !tx.finished);
    expect(pending).toHaveLength(1);
    pending[0]!.succeedRequest();
    pending[0]!.complete();
    await settle();
  };
  async function seedDraft(key: string, draft: Draft) {
    drafts.write(key, draft);
    await commitInput();
  }
  if (draft) {
    await seedDraft(goal.key, draft);
  }
  host.api.getAppState.mockResolvedValue(baseAppState({}, { team: baseTag('team', 'Old sphere') }));
  vi.stubGlobal('indexedDB', database.factory);
  vi.stubGlobal('document', Object.assign(new EventTarget(), { getElementById: () => ({}) }));

  type Request = { messageId: string; message: CompatibilityQuery | Command };
  type Reply = {
    source: object;
    data: { type: string; messageId: string; result?: unknown; error?: string };
  };
  const iframe = new EventTarget();
  type Barrier = {
    received: ReturnType<typeof createDeferred>;
    release: ReturnType<typeof createDeferred>;
    failure?: string;
  };
  let nextReply: Barrier | undefined;
  const windowParent = {
    postMessage: vi.fn(({ messageId, message }: Request) => {
      const barrier = message.cmd === 'compatibility' ? nextReply : undefined;
      if (barrier) nextReply = undefined;
      void host.deliver(message).then(async (result) => {
        barrier?.received.resolve();
        await barrier?.release.promise;
        const reply: Reply = {
          source: windowParent,
          data: barrier?.failure
            ? { type: 'PLUGIN_MESSAGE_ERROR', messageId, error: barrier.failure }
            : { type: 'PLUGIN_MESSAGE_RESPONSE', messageId, result },
        };
        iframe.dispatchEvent(Object.assign(new Event('message'), reply));
      });
    }),
  };
  vi.stubGlobal('window', Object.assign(iframe, { parent: windowParent }));
  interface RawRead {
    keys: readonly string[];
    transport: Promise<ReadSnapshot>;
    subscriptions: () => number;
  }
  const reads: RawRead[] = [];
  let nextRead: ReturnType<typeof createDeferred> | undefined;
  let rejectNext = false;
  const facadeModule = await import('../../src/platform/facade');
  const originalFacade = facadeModule.createHostFacade;
  vi.spyOn(facadeModule, 'createHostFacade').mockImplementation(() => {
    const facade = originalFacade();
    return {
      ...facade,
      read(keys) {
        const transport = facade.read(keys);
        const barrier = nextRead;
        const missing = rejectNext;
        nextRead = undefined;
        rejectNext = false;
        const result = barrier
          ? transport.then(async (snapshot) => {
              await barrier.promise;
              if (missing) throw new Error('Transport read rejected');
              return snapshot;
            })
          : transport;
        const observable = new RawReadPromise((resolve, reject) => {
          void result.then(resolve, reject);
        });
        const then = vi.spyOn(observable, 'then');
        reads.push({
          keys: [...(keys ?? [])],
          transport,
          subscriptions: () => then.mock.calls.length,
        });
        return observable;
      },
    };
  });
  const listResults: Awaited<ReturnType<ReturnType<typeof createDraftStore>['list']>>[] = [];
  const draftModule = await import('../../src/platform/draft-store');
  const originalDraftStore = draftModule.createDraftStore;
  vi.spyOn(draftModule, 'createDraftStore').mockImplementation((factory) => {
    const store = originalDraftStore(factory);
    return {
      ...store,
      async list() {
        const result = await store.list();
        listResults.push(result);
        return result;
      },
    };
  });
  if (options?.readWeeklyOverview) {
    const weekly = await import('../../src/platform/weekly-tasks');
    vi.spyOn(weekly, 'bindWeeklyTaskReader').mockReturnValue(options.readWeeklyOverview);
  }
  beforeView?.(host);
  await import('../../src/ui');
  preact.render();
  const stop = preact.runEffect();
  cleanup = typeof stop === 'function' ? stop : undefined;
  const view = () => preact.render().props as unknown as ComponentProps<typeof App>;
  const tree = () => elements(preact.render());
  const text = () =>
    tree()
      .map(({ props }) => ownText(props.children))
      .join(' ');
  const button = (label: string | RegExp) =>
    tree().find(
      ({ type, props }) =>
        type === 'button' &&
        (typeof label === 'string'
          ? ownText(props.children) === label
          : label.test(ownText(props.children))),
    );
  const click = (label: string | RegExp) => {
    const control = button(label);
    expect(control, `expected a control matching ${String(label)}`).toBeDefined();
    (control!.props.onClick as () => void)();
  };
  const signal = async (hook: PluginHooks) => {
    const callback = hooks.get(hook);
    expect(callback, `iframe subscription to ${hook}`).toBeDefined();
    // Signals have no payload, and their callbacks may start asynchronous rereads.
    void callback!(undefined);
    await settle();
  };
  const holdCompatibility = (failure?: string) => {
    nextReply = {
      received: createDeferred(),
      release: createDeferred(),
      ...(failure === undefined ? {} : { failure }),
    };
    return nextReply;
  };
  const holdRead = (kind: 'received' | 'rejected' = 'received') => {
    nextRead = createDeferred();
    rejectNext = kind === 'rejected';
    return nextRead;
  };
  const unmount = () => {
    cleanup?.();
    cleanup = undefined;
  };
  const commands = (command: string) =>
    host.deliver.mock.calls.filter(([value]) => (value as { cmd?: string }).cmd === command);
  await vi.waitFor(() => {
    expect(view().records[goal.key]).toBeDefined();
  });
  return {
    host,
    view,
    text,
    button,
    click,
    signal,
    commitInput,
    commands,
    holdCompatibility,
    holdRead,
    reads,
    listResults,
    database,
    api,
    seedDraft,
    unmount,
    stateUpdates: () => preact.writes.mock.calls.map(([index]) => index),
    stateWrites: () => preact.writes.mock.calls.length,
    disk: (key = goal.key) => database.committedRows(databaseName).get(key),
  };
}

export async function remount(
  current: Awaited<ReturnType<typeof fixture>>,
  replacement: Record<string, string>,
  kind: 'import' | 'profile',
) {
  current.unmount();
  const { host, database } = current;
  const sameProfile = kind === 'import' ? { context: { host, database } } : undefined;
  if (sameProfile) host.receiveImport(replacement);
  vi.restoreAllMocks();
  vi.resetModules();
  preact.reset();
  return fixture(replacement, undefined, undefined, sameProfile);
}

export const quarterTitle = 'Факты КР для закрытия квартала';
export const chosenPeriod = 'II квартал 2026';
export const otherPeriod = 'III квартал 2026';

export async function openReview(f: Awaited<ReturnType<typeof fixture>>, choose = false) {
  f.click(quarterTitle);
  await settle();
  if (choose) {
    f.click(chosenPeriod);
    await settle();
  }
}

export async function startReviewRead(
  f: Awaited<ReturnType<typeof fixture>>,
  kind: 'received' | 'rejected' = 'received',
) {
  const index = f.reads.length;
  const held = f.holdRead(kind);
  await f.signal(PluginHooks.PERSISTED_DATA_CHANGED);
  expect(f.reads.slice(index).map(({ keys }) => keys)).toEqual([[]]);
  await f.reads[index]!.transport;
  return held;
}

export function expectNoWrites(
  f: Awaited<ReturnType<typeof fixture>>,
  entries = f.host.committed().entries,
  mutations = 0,
) {
  expect(f.host.committed().entries).toEqual(entries);
  expect(f.commands('apply')).toHaveLength(0);
  expect(f.host.api.triggerSync).not.toHaveBeenCalled();
  expect(f.host.api.persistDataSynced).not.toHaveBeenCalled();
  expect(f.database.mutations).toHaveLength(mutations);
}
