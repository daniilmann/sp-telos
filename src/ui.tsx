// Entry of ui.js (iframe).
import type { PluginHooks } from '@super-productivity/plugin-api';
import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { goalRecords, recordAt } from './app/commands';
import { createGoalEditor, type GoalEditor } from './app/goal-editor';
import { resolveLinkedReferences, type LinkedReferences } from './app/initiative-task-links';
import { createKrValueEditor, listKrValueDrafts, type KrValueEditor } from './app/kr-values';
import { createWeeklyTaskDraft } from './app/weekly-task-draft';
import {
  createWeeklyTaskOverview,
  weeklyOverviewTarget,
  type WeeklyTaskOverviewView,
} from './app/weekly-task-overview';
import { isRecordKeyOfKind, WIPE_KEY } from './core/records';
import { createDraftStore } from './platform/draft-store';
import {
  enumerationTimeout,
  newId,
  now,
  type EditorFacade,
  type ReadSnapshot,
} from './platform/facade';
import { createIframeFacade, send } from './platform/iframe-messaging';
import { App } from './ui/App';
import type { WeeklyCommands } from './ui/weekly/WeeklyTaskActions';
import { useWeeklyTaskState } from './ui/weekly/useWeeklyTaskState';

type RefreshHook =
  | PluginHooks.ANY_TASK_UPDATE
  | PluginHooks.DATA_CHANGED
  | PluginHooks.PERSISTED_DATA_CHANGED;

const refreshHooks = [
  'anyTaskUpdate',
  'dataChanged',
  'persistedDataChanged',
] satisfies `${RefreshHook}`[];
const boundaryRetryMs = 5_000;

function isRefreshHook(hook: string): hook is RefreshHook {
  return refreshHooks.some((name) => name === hook);
}

interface ViewActions {
  readonly load: () => void;
  readonly open: (key: string) => void;
  readonly openTask: (taskId: string) => void;
  readonly openSource: (source: string) => void;
  readonly discard: (key: string) => void;
  readonly openMeasurement: (key: string, krKey: string) => void;
  readonly back: (choice?: Parameters<GoalEditor['leave']>[0]) => void;
  readonly resolveWipe: (choice: Parameters<GoalEditor['resolveWipe']>[0]) => void;
  readonly planWeekly?: (taskId: string) => void;
  readonly retryWeekly?: (taskId: string) => void;
  readonly weeklyCommands?: Pick<WeeklyCommands, 'select' | 'edit' | 'apply' | 'setPriority'>;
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

function View() {
  const [data, setData] = useState<{
    snapshot: ReadSnapshot;
    draftKeys: readonly string[];
    measurementDrafts: Awaited<ReturnType<typeof listKrValueDrafts>>;
  }>();
  const [links, setLinks] = useState(emptyLinks);
  const [weekly, setWeekly] = useState<WeeklyTaskOverviewView>();
  const { statuses: weeklyStatuses, forms, events: weeklyEvents } = useWeeklyTaskState();
  const [message, setMessage] = useState('Загрузка…');
  const [model, setModel] = useState<{
    editor: GoalEditor;
    view: ReturnType<GoalEditor['view']>;
    measurements: KrValueEditor;
    measurementView: ReturnType<KrValueEditor['view']>;
  }>();
  const [actions, setActions] = useState<ViewActions>();

  useEffect(() => {
    let active = true;
    let readNumber = 0;
    let selection = 0;
    let displayed = 0;
    let hookFailure = '';
    const stamps = new WeakMap<ReadSnapshot, number>();
    const drafts = createDraftStore();
    const host = createIframeFacade({});
    const facade: EditorFacade = {
      ...host,
      async read(keys?: readonly string[]) {
        const stamp = ++readNumber;
        const compatibilityFailure = 'Только чтение. Не удалось проверить совместимость основы.';
        const compatibility = send({ cmd: 'compatibility' }).then(
          (reason) => {
            if (reason === null) return undefined;
            return typeof reason === 'string' && reason ? reason : compatibilityFailure;
          },
          () => compatibilityFailure,
        );
        const [result, reason] = await Promise.all([host.read(keys), compatibility]);
        const readOnlyReason =
          [result.readOnlyReason, reason].find((issue) => issue && issue !== enumerationTimeout) ??
          result.readOnlyReason ??
          reason;
        const snapshot = readOnlyReason ? { ...result, readOnlyReason } : result;
        stamps.set(snapshot, stamp);
        return snapshot;
      },
    };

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
    let readListLinks: Parameters<typeof createWeeklyTaskOverview>[0]['readLinks'];
    let boundary: number | undefined;
    let boundaryTimer: ReturnType<typeof setTimeout> | undefined;
    let latestWeekly: WeeklyTaskOverviewView | undefined;
    let editorOpen = false;

    function currentPlan(taskId: string, shownToken?: string) {
      if (!editorOpen) return weeklyOverviewTarget(latestWeekly, taskId, shownToken);
    }

    const overview = createWeeklyTaskOverview({
      readOverview: host.readWeeklyOverview,
      readLinks: () => readListLinks(),
      drafts,
      publish(view) {
        latestWeekly = view;
        setWeekly(view);
        void weeklyDraft?.overviewChanged?.();
        const endUtc = view.week?.endUtc;
        if (endUtc === boundary && boundaryTimer !== undefined) return;
        clearTimeout(boundaryTimer);
        boundaryTimer = undefined;
        boundary = endUtc;
        if (endUtc === undefined) return;
        const delay = endUtc - now();
        boundaryTimer = setTimeout(refreshBoundary, delay > 0 ? delay : boundaryRetryMs);
      },
    });
    const weeklyDraft =
      host.weekly &&
      createWeeklyTaskDraft({
        ...host.weekly,
        drafts,
        currentPlan,
        async readPriorityToken(taskId) {
          const overview = await host.readWeeklyOverview();
          if (overview.kind === 'weekly') {
            return overview.active.tasks.find(({ id }) => id === taskId)?.actionRow?.priorityToken;
          }
        },
        sendIntent: host.apply,
        onAccepted: refresh,
        onRemoval: refresh,
        ...weeklyEvents,
      });
    showEditors();

    function showEditors() {
      if (!active) return;
      const view = editor.view();
      if (weeklyDraft && !editorOpen && view.key) {
        weeklyDraft.suspend();
        weeklyEvents.clearStatuses();
      }
      editorOpen = Boolean(view.key);
      setModel({ editor, view, measurements, measurementView: measurements.view() });
    }

    async function publish(snapshot: ReadSnapshot, readReferences = host.readBaseReferences) {
      const stamp = stamps.get(snapshot) ?? 0;
      const latest = () => active && stamp >= displayed;
      const listed = await drafts.list();
      const measurementDrafts = await listKrValueDrafts(drafts, listed.keys);
      if (!latest()) return;
      displayed = stamp;
      setData({ snapshot, draftKeys: listed.keys, measurementDrafts });
      setMessage(listed.failed ? 'Не удалось прочитать список черновиков.' : hookFailure);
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

    async function load(initial = false) {
      const requested = selection;
      try {
        const key = editor.view().key;
        const updateOpen = editor.beginRefresh();
        const updateMeasurements = measurements.beginRefresh();
        const draftKey = measurements.view().draftKey;
        const pending = facade.read([...(key ? [key] : []), ...(draftKey ? [draftKey] : [])]);
        let references: ReturnType<typeof host.readBaseReferences> | undefined;
        const readReferences = () => (references ??= host.readBaseReferences());
        readListLinks = async () => ({ state: await pending, references: await readReferences() });
        void overview.refresh();
        const result = await pending;
        const [listed] = await Promise.all([
          publish(result, readReferences),
          updateOpen(result),
          updateMeasurements(result),
        ]);
        if (initial && listed && result.readOnlyReason === enumerationTimeout) void load();
        const wipe = recordAt(result, WIPE_KEY)?.ver;
        const first = listed?.keys.find((key) => !key.startsWith('weekly:'));
        if (initial && listed && first && wipe) {
          const handled = await drafts.readWipeVersion().catch(() => undefined);
          if (active && selection === requested && !editor.view().key && wipe !== handled) {
            const measurement = listed.measurementDrafts.find(({ key }) => key === first);
            await openCard(measurement?.krKey ?? first, measurement?.key);
          }
        }
      } catch {
        if (active) setMessage('Не удалось прочитать данные.');
      }
    }

    function refresh() {
      if (active) void load();
    }
    function refreshVisible() {
      if (document.visibilityState === 'visible') refresh();
    }
    function refreshBoundary() {
      boundaryTimer = undefined;
      refreshVisible();
    }
    async function openCard(key: string, draftKey?: string) {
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
          hookFailure = 'Не удалось подписаться на обновления. Доступно ручное обновление.';
          if (active) setMessage(hookFailure);
        });
    }
    setActions({
      load: refresh,
      ...(weeklyDraft && {
        planWeekly(taskId: string) {
          const current = currentPlan(taskId);
          if (current) void weeklyDraft.plan(current.row, current.week);
        },
        retryWeekly(taskId: string) {
          if (!editorOpen) void weeklyDraft.retry(taskId);
        },
        weeklyCommands: {
          select(taskId, kind, token) {
            const target = currentPlan(taskId, token);
            if (target) void weeklyDraft.select(target, kind, target.draft);
          },
          edit(taskId, input, reason, draft) {
            if (!editorOpen) void weeklyDraft.editReason(taskId, input, reason, draft);
          },
          apply(taskId, input, token, draft) {
            const target = currentPlan(taskId, token);
            if (target) void weeklyDraft.applyReason(target, input, draft);
          },
          setPriority(taskId, priority, token, priorityToken) {
            const target = currentPlan(taskId, token);
            if (target) void weeklyDraft.setPriority(target, priority, priorityToken);
          },
        },
      }),
      open(key) {
        void openCard(key);
      },
      openTask(taskId) {
        const requested = ++selection;
        void host.selectTask(taskId).catch(() => {
          if (active && selection === requested) setMessage('Не удалось открыть задачу.');
        });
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
          if (left) measurements.close();
          else if (choice === 'stay') measurements.pause(false);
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
    document.addEventListener('visibilitychange', refreshVisible);
    const closeWeekly = () => weeklyDraft?.close();
    window.addEventListener('pagehide', closeWeekly);
    void load(true);
    const draftWatch = setInterval(() => {
      void editor.checkDraft();
      void measurements.checkDraft();
    }, 500);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', refreshVisible);
      window.removeEventListener('pagehide', closeWeekly);
      clearTimeout(boundaryTimer);
      clearInterval(draftWatch);
      overview.close();
      closeWeekly();
      measurements.close();
      editor.close();
    };
  }, [weeklyEvents]);

  if (!model || !actions) return <p role="status">{message}</p>;
  const { editor, view, measurements, measurementView } = model;
  const open = actions.open;
  return (
    <App
      editor={editor}
      view={view}
      measurements={measurements}
      measurementView={measurementView}
      records={data ? goalRecords(data.snapshot) : {}}
      links={links}
      weekly={weekly}
      weeklyStatuses={weeklyStatuses}
      planWeekly={actions.planWeekly}
      retryWeekly={actions.retryWeekly}
      {...(actions.weeklyCommands && {
        weeklyCommands: { ...actions.weeklyCommands, ...forms },
      })}
      draftKeys={data?.draftKeys ?? []}
      measurementDrafts={data?.measurementDrafts ?? []}
      readOnly={data?.snapshot.readOnlyReason}
      message={message}
      open={open}
      refresh={actions.load}
      openTask={actions.openTask}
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

const root = document.getElementById('app');
if (root) render(<View />, root);
