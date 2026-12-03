import { recordAt } from './app/commands';
import type { DraftWipe } from './app/draft-wipe';
import type { GoalEditor } from './app/goal-editor';
import { resolveLinkedReferences, type LinkedReferences } from './app/initiative-task-links';
import { listKrValueDrafts, type KrValueEditor } from './app/kr-values';
import type { QuarterReadOutcome } from './app/quarter-review';
import { WIPE_KEY } from './core/records';
import type { BaseReferences } from './platform/base-references';
import type { DraftStore } from './platform/draft-store';
import {
  enumerationTimeout,
  readJournalWipe,
  type createHostFacade,
  type EditorFacade,
  type ReadSnapshot,
} from './platform/facade';
import { send } from './platform/iframe-messaging';

export interface ViewData {
  readonly snapshot: ReadSnapshot;
  readonly draftKeys: readonly string[];
  readonly measurementDrafts: Awaited<ReturnType<typeof listKrValueDrafts>>;
}

export const emptyLinks: LinkedReferences = {
  projects: {},
  tasks: {},
  tags: {},
  krs: {},
  initiatives: {},
  initiativeRows: [],
  taskRows: [],
  live: new Set(),
};

interface Dependencies {
  readonly host: ReturnType<typeof createHostFacade>;
  readonly drafts: DraftStore;
  readonly wipe: DraftWipe;
  readonly active: () => boolean;
  readonly setData: (data: ViewData) => void;
  readonly setLinks: (links: LinkedReferences) => void;
  readonly setMessage: (message: string) => void;
}

interface RefreshContext {
  readonly editor: GoalEditor;
  readonly measurements: KrValueEditor;
  readonly quarterRoute: () => { fromQuarter: boolean; sameRoute: () => boolean };
  readonly observeQuarterRead: (outcome: QuarterReadOutcome) => void;
}

export function createViewData({
  host,
  drafts,
  wipe,
  active,
  setData,
  setLinks,
  setMessage,
}: Dependencies) {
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

  async function publish(snapshot: ReadSnapshot, sameRoute = () => true) {
    const stamp = stamps.get(snapshot) ?? 0;
    const latest = () => active() && sameRoute() && stamp >= displayed;
    const listed = await drafts.list();
    const measurementDrafts = await listKrValueDrafts(drafts, listed.keys);
    if (!latest()) return;
    displayed = stamp;
    setData({ snapshot, draftKeys: listed.keys, measurementDrafts });
    setMessage(listed.failed ? 'Не удалось прочитать список черновиков.' : '');
    void publishReferences(snapshot, listed.keys, latest);
    return true;
  }

  async function publishReferences(
    snapshot: ReadSnapshot,
    draftKeys: readonly string[],
    latest: () => boolean,
  ) {
    try {
      const references = await host.readBaseReferences();
      const linked = await resolveLinkedReferences(snapshot, references, draftKeys, (key) =>
        drafts.read(key),
      );
      if (latest()) setLinks(linked);
    } catch {
      if (latest()) setMessage('Не удалось прочитать ссылки.');
    }
  }

  async function load(context: RefreshContext, initial = false) {
    const { editor, measurements, quarterRoute, observeQuarterRead } = context;
    const { fromQuarter, sameRoute } = quarterRoute();
    try {
      const key = editor.view().key;
      const updateOpen = editor.beginRefresh();
      const updateMeasurements = measurements.beginRefresh();
      const draftKey = measurements.view().draftKey;
      const keys = [...(key ? [key] : []), ...(draftKey ? [draftKey] : [])];
      const result = await readWithCompatibility(keys, observeQuarterRead);
      const [listed] = await Promise.all([
        publish(result, fromQuarter ? sameRoute : undefined),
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
