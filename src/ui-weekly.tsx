import { requestAssistant, type AssistantHost } from './app/assistant-entry';
import type { ReadSnapshot } from './platform/facade';
import { recordAt } from './app/commands';
import { WIPE_KEY } from './core/records';
import { settleQuarterRoute, type QuarterReadOutcome } from './app/quarter-review';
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

export function createQuarterNavigation(options: {
  active: () => boolean;
  readNumber: () => number;
  editorOpen: () => boolean;
  boundaryExpired: () => boolean;
  refresh: () => void;
  setQuarter: (update: (route: QuarterRoute) => QuarterRoute) => void;
}) {
  let rawCompleted = 0;
  let seenWipe: string | undefined;
  let opened = false;
  let boundary = 0;
  return {
    get opened() {
      return opened;
    },
    get boundary() {
      return boundary;
    },
    observeQuarterRead: (outcome: QuarterReadOutcome) => {
      if (!options.active() || outcome.stamp <= boundary || outcome.stamp <= rawCompleted) return;
      rawCompleted = outcome.stamp;
      const wipe =
        outcome.kind === 'received' ? recordAt(outcome.snapshot, WIPE_KEY)?.ver : undefined;
      const replaced = wipe !== undefined && wipe !== seenWipe;
      if (wipe !== undefined) seenWipe = wipe;
      if (!opened && !replaced) return;
      options.setQuarter((route) => settleQuarterRoute(route, outcome, replaced));
    },
    openQuarter: () => {
      if (options.editorOpen() || opened) return;
      opened = true;
      const stamp = (boundary = options.readNumber());
      options.setQuarter((route) => {
        const key = route.screen === 'list' ? route.selected : null;
        return {
          screen: 'quarter',
          selection: key === null ? { kind: 'pending', key } : { kind: 'explicit', key },
          read: { kind: 'loading', stamp },
        };
      });
      options.refresh();
    },
    closeQuarter: () => {
      if (!opened) return;
      opened = false;
      if (options.boundaryExpired()) options.refresh();
      boundary = options.readNumber();
      options.setQuarter((route) =>
        route.screen === 'quarter'
          ? {
              screen: 'list',
              selected: route.selection.kind === 'explicit' ? route.selection.key : null,
            }
          : route,
      );
    },
  };
}

export function visibleRefresh(refresh: () => void): () => void {
  return () => {
    if (document.visibilityState === 'visible') refresh();
  };
}

export function openAssistantForSnapshot(
  host: AssistantHost,
  snapshot: ReadSnapshot | undefined,
  krRef: string | undefined,
  onResult: (opened: boolean) => void,
): void {
  const record = snapshot && krRef ? recordAt(snapshot, krRef) : undefined;
  const availableKrRefs = new Set(
    krRef && record && 'kind' in record && record.kind === 'kr' ? [krRef] : [],
  );
  void requestAssistant(host, krRef, availableKrRefs).then(onResult);
}

export function bindViewRefreshHooks(
  refresh: () => void,
  active: () => boolean,
  setFailure: (message: string) => void,
): void {
  bindRefreshHooks(refresh, () => {
    if (active()) setFailure('Не удалось подписаться на обновления. Доступно ручное обновление.');
  });
}
