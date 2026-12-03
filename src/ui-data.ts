import type { PluginHooks } from '@super-productivity/plugin-api';
import { recordAt } from './app/commands';
import type { GoalEditor } from './app/goal-editor';
import type { KrValueEditor } from './app/kr-values';
import type { createWeeklyTaskOverview } from './app/weekly-task-overview';
import { WIPE_KEY } from './core/records';
import { resolveLinkedReferences, type LinkedReferences } from './app/initiative-task-links';
import { listKrValueDrafts } from './app/kr-values';
import type { QuarterReadOutcome } from './app/quarter-review';
import type { DraftStore } from './platform/draft-store';
import { enumerationTimeout, type EditorFacade, type ReadSnapshot } from './platform/facade';
import { readJournalWipe } from './platform/facade';
import type { DraftWipe } from './app/draft-wipe';
import type { BaseReferences } from './platform/base-references';
import { send, type createIframeFacade } from './platform/iframe-messaging';

type RefreshHook =
  | PluginHooks.ANY_TASK_UPDATE
  | PluginHooks.DATA_CHANGED
  | PluginHooks.PERSISTED_DATA_CHANGED;

export const refreshHooks = [
  'anyTaskUpdate',
  'dataChanged',
  'persistedDataChanged',
] satisfies `${RefreshHook}`[];

export function isRefreshHook(hook: string): hook is RefreshHook {
  return refreshHooks.some((name) => name === hook);
}

export interface ViewData {
  snapshot: ReadSnapshot;
  draftKeys: readonly string[];
  measurementDrafts: Awaited<ReturnType<typeof listKrValueDrafts>>;
}

const emptyLinks: LinkedReferences = {
  projects: {},
  tasks: {},
  tags: {},
  krs: {},
  initiatives: {},
  initiativeRows: [],
  taskRows: [],
  live: new Set(),
};

export { emptyLinks };

interface LoadContext {
  editor: GoalEditor;
  measurements: KrValueEditor;
  observeQuarterRead: (outcome: QuarterReadOutcome) => void;
  quarterOpen: () => boolean;
  routeBoundary: () => number;
  setReadListLinks: (read: Parameters<typeof createWeeklyTaskOverview>[0]['readLinks']) => void;
  overview: { refresh: () => Promise<void> };
}

export function createViewData({
  host,
  drafts,
  wipe,
  active,
  setData,
  setLinks,
  setMessage,
}: {
  host: ReturnType<typeof createIframeFacade>;
  drafts: DraftStore;
  wipe: DraftWipe;
  active: () => boolean;
  setData: (data: ViewData) => void;
  setLinks: (links: LinkedReferences) => void;
  setMessage: (message: string) => void;
}) {
  let readNumber = 0;
  let displayed = 0;
  const stamps = new WeakMap<ReadSnapshot, number>();
  let wipeRead = 0;
  let observedWipeRead = 0;
  let observedWipe: string | undefined;
  let referenceRead = 0;
  async function observeWipe(stamp: number, version: string | undefined) {
    if (active() && stamp >= observedWipeRead) {
      observedWipeRead = stamp;
      observedWipe = version;
      await wipe.observe(version ?? '');
    }
  }
  async function readWipe() {
    const stamp = ++wipeRead;
    const version = await readJournalWipe();
    await observeWipe(stamp, version);
    return version;
  }
  const facade: EditorFacade = {
    ...host,
    apply: (plan, onIncomplete) =>
      send({ cmd: 'apply', plan }, onIncomplete ? { onIncomplete } : undefined),
    read: (keys) => readWithCompatibility(keys),
  };

  async function readWithCompatibility(
    keys?: readonly string[],
    observeRaw?: (outcome: QuarterReadOutcome) => void,
  ): Promise<ReadSnapshot> {
    const stamp = ++readNumber;
    const wipeStamp = ++wipeRead;
    const compatibilityFailure = 'Только чтение. Не удалось проверить совместимость основы.';
    const compatibility = send({ cmd: 'compatibility' }).then(
      (reason) => {
        if (reason === null) return undefined;
        return typeof reason === 'string' && reason ? reason : compatibilityFailure;
      },
      () => compatibilityFailure,
    );
    const raw = host.read(keys);
    if (observeRaw) {
      void raw.then(
        (snapshot) => {
          observeRaw({ stamp, kind: 'received', snapshot });
        },
        () => {
          observeRaw({ stamp, kind: 'rejected' });
        },
      );
    }
    const [result, reason] = await Promise.all([raw, compatibility]);
    const readOnlyReason =
      [result.readOnlyReason, reason].find((issue) => issue && issue !== enumerationTimeout) ??
      result.readOnlyReason ??
      reason;
    const snapshot = readOnlyReason ? { ...result, readOnlyReason } : result;
    stamps.set(snapshot, stamp);
    await observeWipe(wipeStamp, recordAt(result, WIPE_KEY)?.ver);
    return snapshot;
  }

  async function publish(
    snapshot: ReadSnapshot,
    sameRoute = () => true,
    readReferences = host.readBaseReferences,
  ) {
    const stamp = stamps.get(snapshot) ?? 0;
    const latest = () => active() && sameRoute() && stamp >= displayed;
    const listed = await drafts.list();
    const measurementDrafts = await listKrValueDrafts(drafts, listed.keys);
    if (!latest()) return;
    displayed = stamp;
    setData({ snapshot, draftKeys: listed.keys, measurementDrafts });
    setMessage(listed.failed ? 'Не удалось прочитать список черновиков.' : '');
    void publishReferences(snapshot, listed.keys, latest, readReferences);
    return { keys: listed.keys, measurementDrafts };
  }

  async function publishReferences(
    snapshot: ReadSnapshot,
    draftKeys: readonly string[],
    latest: () => boolean,
    readReferences: typeof host.readBaseReferences,
  ) {
    try {
      const references = await readReferences();
      const linked = await resolveLinkedReferences(snapshot, references, draftKeys, (key) =>
        drafts.read(key),
      );
      if (latest()) setLinks(linked);
    } catch {
      if (latest()) setMessage('Не удалось прочитать ссылки.');
    }
  }

  async function load(context: LoadContext, initial = false) {
    const {
      editor,
      measurements,
      observeQuarterRead,
      quarterOpen,
      routeBoundary,
      setReadListLinks,
      overview,
    } = context;
    const fromQuarter = quarterOpen();
    const boundary = routeBoundary();
    const sameRoute = () => routeBoundary() === boundary;
    try {
      const key = editor.view().key;
      const updateOpen = editor.beginRefresh();
      const updateMeasurements = measurements.beginRefresh();
      const draftKey = measurements.view().draftKey;
      const keys = [...(key ? [key] : []), ...(draftKey ? [draftKey] : [])];
      const pending = readWithCompatibility(keys, observeQuarterRead);
      let references: ReturnType<typeof host.readBaseReferences> | undefined;
      const readReferences = () => (references ??= host.readBaseReferences());
      let firstRead = true;
      setReadListLinks(async () => {
        if (firstRead) {
          firstRead = false;
          return { state: await pending, references: await readReferences() };
        }
        const [state, freshReferences] = await Promise.all([
          readWithCompatibility(),
          host.readBaseReferences(),
        ]);
        return { state, references: freshReferences };
      });
      if (!fromQuarter) void overview.refresh();
      const result = await pending;
      const [listed] = await Promise.all([
        publish(result, fromQuarter ? sameRoute : undefined, readReferences),
        updateOpen(result),
        updateMeasurements(result),
      ]);
      if (initial && listed && result.readOnlyReason === enumerationTimeout) void load(context);
    } catch {
      if (active() && !fromQuarter && sameRoute()) setMessage('Не удалось прочитать данные.');
    }
  }

  function refreshJournal(
    journal: { refresh: () => Promise<void> },
    setReferences: (references: BaseReferences) => void,
  ) {
    const requested = ++referenceRead;
    void journal.refresh();
    return host.readBaseReferences(['tasks']).then((references) => {
      if (active() && requested === referenceRead) setReferences(references);
    });
  }

  return {
    facade,
    publish,
    load,
    readWipe,
    refreshJournal,
    get readNumber() {
      return readNumber;
    },
    get observedWipe() {
      return observedWipe;
    },
  };
}
