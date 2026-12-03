// Entry of ui.js (iframe).
import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { goalRecords, recordAt } from './app/commands';
import { createGoalEditor, type GoalEditor } from './app/goal-editor';
import { createKrValueEditor, type KrValueEditor } from './app/kr-values';
import { createWeeklyTaskDraft } from './app/weekly-task-draft';
import {
  createWeeklyTaskOverview,
  weeklyOverviewTarget,
  type WeeklyTaskOverviewView,
} from './app/weekly-task-overview';
import { bindWeeklyArchiveRestore } from './app/weekly-task-restore';
import {
  projectQuarterSnapshot,
  settleQuarterRoute,
  type QuarterReadOutcome,
  type QuarterRoute,
} from './app/quarter-review';
import { isRecordKeyOfKind, WIPE_KEY } from './core/records';
import { createDraftStore } from './platform/draft-store';
import { newId, now } from './platform/facade';
import { createIframeFacade } from './platform/iframe-messaging';
import { createViewData, emptyLinks, isRefreshHook, refreshHooks, type ViewData } from './ui-data';
import { App } from './ui/App';
import { bindWeeklyCommands, useWeeklyTaskState } from './ui/weekly/useWeeklyTaskState';

const boundaryRetryMs = 5_000;

interface ViewActions {
  readonly load: () => void;
  readonly openQuarter: () => void;
  readonly closeQuarter: () => void;
  readonly clarifyQuarter: (key: string) => void;
  readonly open: (key: string) => void;
  readonly openTask: (taskId: string) => void;
  readonly openSource: (source: string) => void;
  readonly discard: (key: string) => void;
  readonly openMeasurement: (key: string, krKey: string) => void;
  readonly back: (choice?: Parameters<GoalEditor['leave']>[0]) => void;
  readonly resolveWipe: (choice: Parameters<GoalEditor['resolveWipe']>[0]) => void;
  readonly planWeekly?: (taskId: string) => void;
  readonly retryWeekly?: (taskId: string) => void;
  readonly weeklyCommands?: ReturnType<typeof bindWeeklyCommands>;
}

function View() {
  const [data, setData] = useState<ViewData>();
  const [links, setLinks] = useState(emptyLinks);
  const [weekly, setWeekly] = useState<WeeklyTaskOverviewView>();
  const { statuses: weeklyStatuses, forms, events: weeklyEvents } = useWeeklyTaskState();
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
    let selection = 0;
    let rawCompleted = 0;
    let seenWipe: string | undefined;
    let quarterOpen = false;
    let routeBoundary = 0;
    let returnToQuarter = false;
    const drafts = createDraftStore();
    const host = createIframeFacade({});
    const dataSource = createViewData({
      host,
      drafts,
      active: () => active,
      setData,
      setLinks,
      setMessage,
    });
    const { facade, publish } = dataSource;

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
        onReturnReasonRejected: refresh,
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

    function observeQuarterRead(outcome: QuarterReadOutcome) {
      if (!active || outcome.stamp <= routeBoundary || outcome.stamp <= rawCompleted) return;
      rawCompleted = outcome.stamp;
      const wipe =
        outcome.kind === 'received' ? recordAt(outcome.snapshot, WIPE_KEY)?.ver : undefined;
      const replaced = wipe !== undefined && wipe !== seenWipe;
      if (wipe !== undefined) seenWipe = wipe;
      if (!quarterOpen && !replaced) return;
      setQuarter((route) => settleQuarterRoute(route, outcome, replaced));
    }

    function load(initial = false) {
      return dataSource.load(
        {
          editor,
          measurements,
          observeQuarterRead,
          quarterOpen: () => quarterOpen,
          routeBoundary: () => routeBoundary,
          selection: () => selection,
          setReadListLinks: (read) => {
            readListLinks = read;
          },
          overview,
          openCard,
        },
        initial,
      );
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

    function openQuarter() {
      if (editor.view().key || quarterOpen) return;
      quarterOpen = true;
      const stamp = (routeBoundary = dataSource.readNumber);
      setQuarter((route) => {
        const key = route.screen === 'list' ? route.selected : null;
        return {
          screen: 'quarter',
          selection: key === null ? { kind: 'pending', key } : { kind: 'explicit', key },
          read: { kind: 'loading', stamp },
        };
      });
      refresh();
    }

    function closeQuarter() {
      if (!quarterOpen) return;
      quarterOpen = false;
      if (boundary !== undefined && boundary <= now()) refresh();
      routeBoundary = dataSource.readNumber;
      setQuarter((route) =>
        route.screen === 'quarter'
          ? {
              screen: 'list',
              selected: route.selection.kind === 'explicit' ? route.selection.key : null,
            }
          : route,
      );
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
      ...(weeklyDraft && {
        planWeekly(taskId: string) {
          const current = currentPlan(taskId);
          if (current) void weeklyDraft.plan(current.row, current.week);
        },
        retryWeekly(taskId: string) {
          if (!editorOpen) void weeklyDraft.retry(taskId);
        },
        weeklyCommands: bindWeeklyCommands(
          weeklyDraft,
          currentPlan,
          () => editorOpen,
          bindWeeklyArchiveRestore(
            weeklyDraft,
            host.readWeeklyOverview,
            () => host.readBaseReferences(['tasks']),
            () => {
              if (active && !editorOpen) return latestWeekly;
            },
            () => selection,
            refresh,
          ),
        ),
      }),
      openQuarter,
      closeQuarter,
      clarifyQuarter(key) {
        void openCard(key, undefined, true);
      },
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
  const quarterView =
    quarter.screen === 'quarter' && !view.key
      ? {
          model: projectQuarterSnapshot(quarter.read, quarter.selection.key),
          hookFailure,
          onSelect: (key: string | null) => {
            setQuarter((route) =>
              route.screen === 'quarter'
                ? { ...route, selection: { kind: 'explicit', key } }
                : route,
            );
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
      message={message || hookFailure}
      open={open}
      refresh={actions.load}
      openTask={actions.openTask}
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

const root = document.getElementById('app');
if (root) render(<View />, root);
