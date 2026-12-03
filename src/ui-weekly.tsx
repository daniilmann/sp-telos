import { DraftWipeQuestion } from './ui/DraftWipeQuestion';
import { JournalView } from './ui/journal/JournalView';
import { journalReferenceOptions } from './app/journal-model';
import type { createJournalEditor, JournalViewState } from './app/journal-editor';
import type { BaseReferences } from './platform/base-references';
import type { GoalEditor } from './app/goal-editor';
import type { DraftWipeChoice, DraftWipeView } from './app/draft-wipe';
import { projectQuarterSnapshot, type QuarterRoute } from './app/quarter-review';
import { createWeeklyTaskDraft } from './app/weekly-task-draft';
import {
  createWeeklyTaskOverview,
  weeklyOverviewTarget,
  type WeeklyTaskOverviewView,
} from './app/weekly-task-overview';
import { bindWeeklyArchiveRestore } from './app/weekly-task-restore';
import type { createJournalHost } from './platform/journal-drafts';
import { isRefreshHook, refreshHooks } from './ui-data';
import { now } from './platform/facade';
import type { createIframeFacade } from './platform/iframe-messaging';
import { bindWeeklyCommands, type useWeeklyTaskState } from './ui/weekly/useWeeklyTaskState';

const boundaryRetryMs = 5_000;

export function createWeeklyUi({
  host,
  drafts,
  events,
  setWeekly,
  refresh,
  isBlocked,
  isActive,
  selection,
  refreshVisible,
}: {
  host: ReturnType<typeof createIframeFacade>;
  drafts: ReturnType<typeof createJournalHost>['knownDrafts'];
  events: ReturnType<typeof useWeeklyTaskState>['events'];
  setWeekly: (view: WeeklyTaskOverviewView) => void;
  refresh: () => void;
  isBlocked: () => boolean;
  isActive: () => boolean;
  selection: () => number;
  refreshVisible: () => void;
}) {
  let readListLinks: Parameters<typeof createWeeklyTaskOverview>[0]['readLinks'];
  let boundary: number | undefined;
  let boundaryTimer: ReturnType<typeof setTimeout> | undefined;
  let latestWeekly: WeeklyTaskOverviewView | undefined;
  function currentPlan(taskId: string, shownToken?: string) {
    if (!isBlocked()) return weeklyOverviewTarget(latestWeekly, taskId, shownToken);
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
      boundaryTimer = setTimeout(
        () => {
          boundaryTimer = undefined;
          refreshVisible();
        },
        delay > 0 ? delay : boundaryRetryMs,
      );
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
      ...events,
    });
  const actions = weeklyDraft
    ? {
        planWeekly(taskId: string) {
          const current = currentPlan(taskId);
          if (current) void weeklyDraft.plan(current.row, current.week);
        },
        retryWeekly(taskId: string) {
          if (!isBlocked()) void weeklyDraft.retry(taskId);
        },
        weeklyCommands: bindWeeklyCommands(
          weeklyDraft,
          currentPlan,
          isBlocked,
          bindWeeklyArchiveRestore(
            weeklyDraft,
            host.readWeeklyOverview,
            () => host.readBaseReferences(['tasks']),
            () => {
              if (isActive() && !isBlocked()) return latestWeekly;
            },
            selection,
            refresh,
          ),
        ),
      }
    : {};
  return {
    overview,
    weeklyDraft,
    actions,
    setReadListLinks(read: typeof readListLinks) {
      readListLinks = read;
    },
    boundaryExpired: () => boundary !== undefined && boundary <= now(),
    clearBoundary: () => {
      clearTimeout(boundaryTimer);
    },
  };
}

export interface ViewActions {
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
  readonly planWeekly?: (taskId: string) => void;
  readonly retryWeekly?: (taskId: string) => void;
  readonly weeklyCommands?: ReturnType<typeof bindWeeklyCommands>;
  readonly answerWipe: (choice: DraftWipeChoice, question: DraftWipeView) => void;
  readonly retryWipe: () => void;
  readonly showJournal: () => void;
  readonly journalBack: (choice?: Parameters<GoalEditor['leave']>[0]) => void;
  readonly showGoals: () => void;
}

export function quarterViewFor(
  quarter: QuarterRoute,
  editorKey: string | undefined,
  hookFailure: string,
  setQuarter: (update: (route: QuarterRoute) => QuarterRoute) => void,
  actions: ViewActions,
) {
  return quarter.screen === 'quarter' && !editorKey
    ? {
        model: projectQuarterSnapshot(quarter.read, quarter.selection.key),
        hookFailure,
        onSelect: (key: string | null) => {
          setQuarter((route) =>
            route.screen === 'quarter' ? { ...route, selection: { kind: 'explicit', key } } : route,
          );
        },
        onBack: actions.closeQuarter,
        onClarify: actions.clarifyQuarter,
      }
    : undefined;
}

export function bindRefreshHooks(refresh: () => void, onFailure: () => void) {
  for (const hook of refreshHooks) {
    if (!isRefreshHook(hook)) continue;
    void Promise.resolve()
      .then(PluginAPI.registerHook.bind(PluginAPI, hook, refresh))
      .catch(onFailure);
  }
}

export function renderWipe(
  wipe: { view: DraftWipeView; keys: readonly string[] } | undefined,
  actions: ViewActions,
) {
  return (
    wipe && <DraftWipeQuestion {...wipe} answer={actions.answerWipe} retry={actions.retryWipe} />
  );
}

export function renderJournal(
  visible: boolean,
  model: { editor: ReturnType<typeof createJournalEditor>; view: JournalViewState } | undefined,
  references: BaseReferences,
  actions: ViewActions,
) {
  return (
    visible &&
    model && (
      <JournalView
        editor={model.editor}
        view={model.view}
        references={journalReferenceOptions(model.view.snapshot, references)}
        refresh={actions.load}
        leave={actions.journalBack}
      />
    )
  );
}
