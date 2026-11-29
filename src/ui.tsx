// Entry of ui.js (iframe).
import type { PluginHooks } from '@super-productivity/plugin-api';
import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { goalRecords, recordAt } from './app/commands';
import { createGoalEditor, type GoalEditor } from './app/goal-editor';
import { resolveLinkedReferences, type LinkedReferences } from './app/initiative-task-links';
import { createKrValueEditor, listKrValueDrafts, type KrValueEditor } from './app/kr-values';
import {
  projectQuarterSnapshot,
  settleQuarterRead,
  type QuarterReadOutcome,
  type QuarterReadState,
} from './app/quarter-review';
import { isRecordKeyOfKind, WIPE_KEY } from './core/records';
import { createDraftStore } from './platform/draft-store';
import {
  createHostFacade,
  enumerationTimeout,
  newId,
  now,
  type EditorFacade,
  type ReadSnapshot,
} from './platform/facade';
import { send } from './platform/iframe-messaging';
import { App } from './ui/App';

type RefreshHook = PluginHooks.DATA_CHANGED | PluginHooks.PERSISTED_DATA_CHANGED;

const refreshHooks = ['dataChanged', 'persistedDataChanged'] satisfies `${RefreshHook}`[];

function isRefreshHook(hook: string): hook is RefreshHook {
  return refreshHooks.some((name) => name === hook);
}

interface ViewActions {
  readonly load: () => void;
  readonly openQuarter: () => void;
  readonly closeQuarter: () => void;
  readonly clarifyQuarter: (key: string) => void;
  readonly open: (key: string) => void;
  readonly openSource: (source: string) => void;
  readonly discard: (key: string) => void;
  readonly openMeasurement: (key: string, krKey: string) => void;
  readonly back: (choice?: Parameters<GoalEditor['leave']>[0]) => void;
  readonly resolveWipe: (choice: Parameters<GoalEditor['resolveWipe']>[0]) => void;
}

type QuarterRoute =
  | { readonly screen: 'list'; readonly selected: string | null }
  | {
      readonly screen: 'quarter';
      readonly selected: string | null;
      readonly read: QuarterReadState;
    };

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

function View() {
  const [data, setData] = useState<{
    snapshot: ReadSnapshot;
    draftKeys: readonly string[];
    measurementDrafts: Awaited<ReturnType<typeof listKrValueDrafts>>;
  }>();
  const [links, setLinks] = useState(emptyLinks);
  const [message, setMessage] = useState('Загрузка…');
  const [hookFailure, setHookFailure] = useState('');
  const [model, setModel] = useState<{
    editor: GoalEditor;
    view: ReturnType<GoalEditor['view']>;
    measurements: KrValueEditor;
    measurementView: ReturnType<KrValueEditor['view']>;
  }>();
  const [actions, setActions] = useState<ViewActions>();
  const [quarter, setQuarter] = useState<QuarterRoute>({
    screen: 'list',
    selected: null,
  });

  useEffect(() => {
    let active = true;
    let readNumber = 0;
    let selection = 0;
    let displayed = 0;
    let rawCompleted = 0;
    let seenWipe: string | undefined;
    let quarterOpen = false;
    let routeBoundary = 0;
    let returnToQuarter = false;
    const stamps = new WeakMap<ReadSnapshot, number>();
    const drafts = createDraftStore();
    const host = createHostFacade();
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
      return snapshot;
    }

    const editor = createGoalEditor({
      facade,
      drafts,
      now,
      newId,
      readForStatus: host.read,
      onRead(snapshot) {
        void publish(snapshot);
      },
      onChange: showEditors,
    });
    const measurements = createKrValueEditor({ facade, drafts, now, newId, onChange: showEditors });
    showEditors();

    function showEditors() {
      if (active)
        setModel({
          editor,
          view: editor.view(),
          measurements,
          measurementView: measurements.view(),
        });
    }

    function observeQuarterRead(outcome: QuarterReadOutcome) {
      if (!active || outcome.stamp <= routeBoundary || outcome.stamp <= rawCompleted) return;
      rawCompleted = outcome.stamp;
      const wipe =
        outcome.kind === 'received' ? recordAt(outcome.snapshot, WIPE_KEY)?.ver : undefined;
      const replaced = wipe !== undefined && wipe !== seenWipe;
      if (wipe !== undefined) seenWipe = wipe;
      if (!quarterOpen && !replaced) return;
      setQuarter((route) => {
        const selected = replaced ? null : route.selected;
        if (route.screen === 'list') return { ...route, selected };

        const read = settleQuarterRead(route.read, outcome);
        if (read === route.read) return route;
        return {
          ...route,
          selected: selected ?? initialQuarter(route.read, read, replaced),
          read,
        };
      });
    }

    async function publish(snapshot: ReadSnapshot) {
      const stamp = stamps.get(snapshot) ?? 0;
      const latest = () => active && stamp >= displayed;
      const listed = await drafts.list();
      const measurementDrafts = await listKrValueDrafts(drafts, listed.keys);
      if (!latest()) return;
      displayed = stamp;
      setData({ snapshot, draftKeys: listed.keys, measurementDrafts });
      setMessage(listed.failed ? 'Не удалось прочитать список черновиков.' : '');
      void publishReferences(snapshot, listed.keys, latest);
      return { keys: listed.keys, measurementDrafts };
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

    async function load(initial = false) {
      const fromQuarter = quarterOpen;
      const boundary = routeBoundary;
      try {
        const key = editor.view().key;
        const updateOpen = editor.beginRefresh();
        const updateMeasurements = measurements.beginRefresh();
        const draftKey = measurements.view().draftKey;
        const keys = [...(key ? [key] : []), ...(draftKey ? [draftKey] : [])];
        const result = await readWithCompatibility(keys, observeQuarterRead);
        const [listed] = await Promise.all([
          publish(result),
          updateOpen(result),
          updateMeasurements(result),
        ]);
        if (initial && listed && result.readOnlyReason === enumerationTimeout) void load();
        const wipe = recordAt(result, WIPE_KEY)?.ver;
        if (initial && listed?.keys[0] && wipe) {
          const handled = await drafts.readWipeVersion().catch(() => undefined);
          if (active && !editor.view().key && wipe !== handled) {
            const first = listed.keys[0];
            const measurement = listed.measurementDrafts.find(({ key }) => key === first);
            await openCard(measurement?.krKey ?? first, measurement?.key);
          }
        }
      } catch {
        if (active && !fromQuarter && routeBoundary === boundary)
          setMessage('Не удалось прочитать данные.');
      }
    }

    function refresh() {
      if (active) void load();
    }

    function openQuarter() {
      if (editor.view().key || quarterOpen) return;
      quarterOpen = true;
      const stamp = (routeBoundary = readNumber);
      setQuarter(({ selected }) => ({
        screen: 'quarter',
        selected,
        read: { kind: 'loading', stamp },
      }));
      refresh();
    }

    function closeQuarter() {
      if (!quarterOpen) return;
      quarterOpen = false;
      routeBoundary = readNumber;
      setQuarter(({ selected }) => ({ screen: 'list', selected }));
    }

    async function openCard(key: string, draftKey?: string, clarify = false) {
      returnToQuarter = clarify && quarterOpen;
      closeQuarter();
      const requested = ++selection;
      await editor.open(key);
      if (!active || requested !== selection || editor.view().key !== key) return;
      if (isRecordKeyOfKind(key, 'kr')) await measurements.open(key, draftKey);
    }
    for (const hook of refreshHooks) {
      if (!isRefreshHook(hook)) continue;
      void Promise.resolve()
        .then(PluginAPI.registerHook.bind(PluginAPI, hook, refresh))
        .catch(() => {
          if (active)
            setHookFailure('Не удалось подписаться на обновления. Доступно ручное обновление.');
        });
    }
    setActions({
      load: refresh,
      openQuarter,
      closeQuarter,
      clarifyQuarter(key) {
        void openCard(key, undefined, true);
      },
      open(key) {
        void openCard(key);
      },
      openMeasurement(key, krKey) {
        void openCard(krKey, key);
      },
      openSource(source) {
        const requested = ++selection;
        void host
          .linkedRecordKey(source)
          .then((key) => {
            if (active && requested === selection) return editor.open(key, source);
            return undefined;
          })
          .catch(() => {
            if (active && requested === selection) setMessage('Не удалось определить ключ записи.');
          });
      },
      discard(key) {
        drafts.remove(key);
        void drafts.flush().then((result) => {
          if (result.ok) refresh();
          else if (active) setMessage('Черновик не удалён.');
        });
      },
      back(choice) {
        measurements.pause();
        const requested = ++selection;
        void editor.leave(choice, measurements.view().draftKey).then((left) => {
          if (!active || selection !== requested) return;
          if (left) {
            measurements.close();
            if (returnToQuarter) {
              returnToQuarter = false;
              openQuarter();
              return;
            }
          } else if (choice === 'stay') measurements.pause(false);
          if (left || choice === 'stay') refresh();
        });
      },
      resolveWipe(choice) {
        const requested = selection;
        const { key } = measurements.view();
        measurements.pause();
        void editor.resolveWipe(choice).then(async () => {
          if (!active || selection !== requested) return;
          if (key && choice === 'discard' && !editor.view().wipe) await measurements.open(key);
          else measurements.pause(false);
          refresh();
        });
      },
    });
    void load(true);
    const draftWatch = setInterval(() => {
      void editor.checkDraft();
      void measurements.checkDraft();
    }, 500);
    return () => {
      active = false;
      clearInterval(draftWatch);
      measurements.close();
      editor.close();
    };
  }, []);

  if (!model || !actions) return <p role="status">{message}</p>;
  const { editor, view, measurements, measurementView } = model;
  const open = actions.open;
  const quarterView =
    quarter.screen === 'quarter' && !view.key
      ? {
          model: projectQuarterSnapshot(quarter.read, quarter.selected),
          hookFailure,
          onSelect: (selected: string | null) => {
            setQuarter((route) => (route.screen === 'quarter' ? { ...route, selected } : route));
          },
          onBack: actions.closeQuarter,
          onClarify: actions.clarifyQuarter,
        }
      : undefined;
  return (
    <App
      editor={editor}
      view={view}
      measurements={measurements}
      measurementView={measurementView}
      records={data ? goalRecords(data.snapshot) : {}}
      links={links}
      draftKeys={data?.draftKeys ?? []}
      measurementDrafts={data?.measurementDrafts ?? []}
      readOnly={data?.snapshot.readOnlyReason}
      message={message || hookFailure}
      open={open}
      refresh={actions.load}
      quarter={quarterView}
      openQuarter={actions.openQuarter}
      openSource={actions.openSource}
      openMeasurement={actions.openMeasurement}
      resolveWipe={actions.resolveWipe}
      discard={actions.discard}
      create={(kind) => {
        open(`${kind}:${newId()}`);
      }}
      back={actions.back}
    />
  );
}

function initialQuarter(
  previous: QuarterReadState,
  read: QuarterReadState,
  replaced: boolean,
): string | null {
  if (read.kind !== 'received' || (!replaced && previous.kind !== 'loading' && previous.snapshot))
    return null;
  const { incomplete, labels } = projectQuarterSnapshot(read, null);
  const only = labels[0];
  return !incomplete && labels.length === 1 && only?.kind === 'period' ? only.key : null;
}

const root = document.getElementById('app');
if (root) render(<View />, root);
