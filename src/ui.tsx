// Entry of ui.js (iframe).
import { createQuarterView } from './ui/reviews/QuarterReview';
import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { AssistantHost } from './app/assistant-entry';
import { goalRecords } from './app/commands';
import type { DraftWipeView } from './app/draft-wipe';
import { createGoalEditor, type GoalEditor } from './app/goal-editor';
import type { WatchKrBlocks } from './app/kr-blocks';
import { createKrValueEditor, type KrValueEditor } from './app/kr-values';
import type { WeeklyTaskOverviewView } from './app/weekly-task-overview';
import { createJournalEditor, type JournalViewState } from './app/journal-editor';
import type { QuarterRoute } from './app/quarter-review';
import { isRecordKeyOfKind } from './core/records';
import { newId, now, type ReadSnapshot } from './platform/facade';
import { createIframeFacade } from './platform/iframe-messaging';
import { createViewData, emptyLinks, type ViewData } from './ui-data';
import { App } from './ui/App';
import { useWeeklyTaskState } from './ui/weekly/useWeeklyTaskState';
import {
  bindViewRefreshHooks,
  createQuarterNavigation,
  visibleRefresh,
  openAssistantForSnapshot,
  createWeeklyUi,
  renderJournal,
  renderWipe,
  type ViewActions,
} from './ui-weekly';
import type { BaseReferences } from './platform/base-references';
import { draftWipeFor } from './platform/draft-wipe';
import { createJournalHost } from './platform/journal-drafts';
function View() {
  const [data, setData] = useState<ViewData>();
  const [links, setLinks] = useState(emptyLinks);
  const [weekly, setWeekly] = useState<WeeklyTaskOverviewView>();
  const { statuses: weeklyStatuses, forms, events: weeklyEvents } = useWeeklyTaskState();
  const [message, setMessage] = useState('Загрузка…');
  const [hookFailure, setHookError] = useState('');
  const [assistantUnavailable, setAssistantUnavailable] = useState(false);
  const [model, setModel] = useState<{
    editor: GoalEditor;
    view: ReturnType<GoalEditor['view']>;
    measurements: KrValueEditor;
  }>();
  const [actions, setActions] = useState<
    ViewActions & {
      openAssistant: ((krRef?: string) => void) | undefined;
      watchKrBlocks: WatchKrBlocks | undefined;
    }
  >();
  const [section, setSection] = useState<'goals' | 'journal'>('goals');
  const [journalModel, setJournalModel] = useState<{
    editor: ReturnType<typeof createJournalEditor>;
    view: JournalViewState;
  }>();
  const [journalReferences, setJournalReferences] = useState<BaseReferences>({});
  const [wipeState, setWipeState] = useState<{ view: DraftWipeView; keys: readonly string[] }>();
  const [quarter, setQuarter] = useState<QuarterRoute>({
    screen: 'list',
    selected: null,
  });
  useEffect(() => {
    let active = true;
    const viewActive = () => active;
    let selection = 0;
    let journalVisible = false;
    let goToJournal = false;
    let goToGoals = false;
    let returnToQuarter = false;
    let displayedSnapshot: ReadSnapshot | undefined;
    const assistantHost: typeof PluginAPI &
      AssistantHost & { watchAssistantKrBlocks?: WatchKrBlocks } = PluginAPI;
    const journalHost = createJournalHost(PluginAPI);
    const drafts = journalHost.knownDrafts;
    const wipe = draftWipeFor(drafts, {
      observedByView: true,
      active: viewActive,
      include: journalHost.includesWipeDraft,
      protectedKey: (key) => journal.protectsDraft(key),
      onChange() {
        if (active) {
          setWipeState({ view: wipe.view(), keys: wipe.keys() });
          showJournalEditor();
        }
      },
      onRemoved(key, draft) {
        if (!active) return;
        journal.forgetWipedDraft(key, draft);
        editor.forgetWipedDraft(key);
        const measurement = measurements.view();
        if (measurement.draftKey === key) void measurements.open(measurement.key);
      },
    });
    const host = createIframeFacade({});
    const viewData = createViewData({
      host,
      drafts,
      wipe,
      active: viewActive,
      setData: (value) => {
        displayedSnapshot = value.snapshot;
        setData(value);
      },
      setLinks,
      setMessage,
    });
    const { publish, readWipe } = viewData;
    const stamps = new WeakMap<ReadSnapshot, number>();
    const facade = {
      ...viewData.facade,
      async read(keys?: readonly string[]) {
        const pending = viewData.facade.read(keys);
        const stamp = viewData.readNumber;
        const snapshot = await pending;
        stamps.set(snapshot, stamp);
        return snapshot;
      },
    };

    const isCurrentRead = (snapshot: ReadSnapshot) =>
      active && stamps.get(snapshot) === viewData.readNumber;
    const editor = createGoalEditor({
      facade,
      drafts,
      now,
      newId,
      readForStatus: host.read,
      isCurrentRead,
      onRead(snapshot) {
        void publish(snapshot);
      },
      onChange: showEditors,
    });
    const measurements = createKrValueEditor({ facade, drafts, now, newId, onChange: showEditors });
    let editorOpen = false;
    const weeklyUi = createWeeklyUi({
      host,
      drafts,
      events: weeklyEvents,
      setWeekly,
      refresh,
      isBlocked: () => editorOpen || journalVisible,
      isActive: viewActive,
      selection: () => selection,
      refreshVisible: () => {
        refreshVisible();
      },
    });
    const { overview, weeklyDraft } = weeklyUi;
    const journal = createJournalEditor({
      ...journalHost,
      facade: { ...journalHost.facade, readWipe },
      wipeBlocks: (expected) => expected !== viewData.observedWipe || wipe.view().phase !== 'idle',
      now,
      newId,
      onChange: showJournalEditor,
    });
    showEditors();
    showJournalEditor();
    function showJournalEditor() {
      if (active) setJournalModel({ editor: journal, view: journal.view() });
    }
    function showEditors() {
      if (!active) return;
      const view = editor.view();
      if (weeklyDraft && !editorOpen && view.key) {
        weeklyDraft.suspend();
        weeklyEvents.clearStatuses();
      }
      editorOpen = Boolean(view.key);
      setModel({ editor, view, measurements });
    }
    const quarterNavigation = createQuarterNavigation({
      active: viewActive,
      readNumber: () => viewData.readNumber,
      editorOpen: () => Boolean(editor.view().key),
      boundaryExpired: () => weeklyUi.boundaryExpired(),
      refresh,
      setQuarter,
    });
    const { observeQuarterRead, openQuarter, closeQuarter } = quarterNavigation;
    function load(initial = false) {
      return viewData.load(
        {
          editor,
          measurements,
          observeQuarterRead,
          quarterOpen: () => quarterNavigation.opened,
          routeBoundary: () => quarterNavigation.boundary,
          setReadListLinks: (read) => {
            weeklyUi.setReadListLinks(read);
          },
          overview,
        },
        initial,
      );
    }
    function refresh() {
      if (!active) return;
      if (journalVisible) {
        void viewData.refreshJournal(journal, setJournalReferences);
      } else void load();
    }
    async function respondToWipe(action: () => Promise<void>) {
      await readWipe();
      if (!active) return;
      await action();
      if (!viewActive()) return;
      if (journalVisible) void journal.refreshDrafts();
      else refresh();
    }
    function enterJournal() {
      goToJournal = false;
      weeklyDraft?.suspend();
      weeklyEvents.clearStatuses();
      returnToQuarter = false;
      journalVisible = true;
      closeQuarter();
      setSection('journal');
      refresh();
    }
    function goalBack(choice?: Parameters<GoalEditor['leave']>[0]) {
      if (choice === 'stay') goToJournal = false;
      measurements.pause();
      const requested = ++selection;
      void editor.leave(choice, measurements.view().draftKey).then((left) => {
        if (!active || selection !== requested) return;
        if (left) {
          measurements.close();
          if (returnToQuarter && !goToJournal) {
            returnToQuarter = false;
            openQuarter();
            return;
          }
          returnToQuarter = false;
        } else if (choice === 'stay') measurements.pause(false);
        if (left && goToJournal) enterJournal();
        else if (left || choice === 'stay') refresh();
      });
    }
    function journalBack(choice?: Parameters<GoalEditor['leave']>[0]) {
      if (choice === 'stay') goToGoals = false;
      void journal.leave(choice).then((left) => {
        if (!active || !left || !goToGoals) return;
        goToGoals = false;
        journalVisible = false;
        setSection('goals');
        refresh();
      });
    }
    const refreshVisible = visibleRefresh(refresh);

    function openAssistant(krRef?: string) {
      setAssistantUnavailable(false);
      openAssistantForSnapshot(assistantHost, displayedSnapshot, krRef, (opened) => {
        if (active) setAssistantUnavailable(!opened);
      });
    }

    async function openCard(key: string, draftKey?: string, clarify = false) {
      returnToQuarter = clarify && quarterNavigation.opened;
      closeQuarter();
      const requested = ++selection;
      await editor.open(key);
      if (!active || requested !== selection || editor.view().key !== key) return;
      if (isRecordKeyOfKind(key, 'kr')) await measurements.open(key, draftKey);
    }
    bindViewRefreshHooks(PluginAPI.registerHook.bind(PluginAPI), refresh, viewActive, setHookError);
    setActions({
      load: refresh,
      ...weeklyUi.actions,
      openAssistant: typeof assistantHost.openAssistant === 'function' ? openAssistant : undefined,
      watchKrBlocks:
        'watchAssistantKrBlocks' in assistantHost &&
        typeof assistantHost.watchAssistantKrBlocks === 'function'
          ? assistantHost.watchAssistantKrBlocks.bind(assistantHost)
          : undefined,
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
      back: goalBack,
      showJournal() {
        if (!editor.view().key) enterJournal();
        else {
          goToJournal = true;
          goalBack();
        }
      },
      journalBack,
      showGoals() {
        goToGoals = true;
        journalBack();
      },
      answerWipe(choice, question) {
        void respondToWipe(() => wipe.answer(choice, question));
      },
      retryWipe() {
        void respondToWipe(() => wipe.retry());
      },
    });
    document.addEventListener('visibilitychange', refreshVisible);
    const closeWeekly = () => weeklyDraft?.close();
    window.addEventListener('pagehide', closeWeekly);
    void load(true);
    const draftWatch = setInterval(() => {
      for (const draftEditor of [editor, measurements]) void draftEditor.checkDraft();
      if (journalVisible) void journal.checkAccess(journalHost.probeSyncReady);
    }, 500);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', refreshVisible);
      window.removeEventListener('pagehide', closeWeekly);
      weeklyUi.clearBoundary();
      clearInterval(draftWatch);
      overview.close();
      closeWeekly();
      measurements.close();
      editor.close();
      journal.close();
    };
  }, [weeklyEvents]);
  if (!model || !actions) return <p role="status">{message}</p>;
  const { editor, view, measurements } = model;
  const quarterView = view.key
    ? undefined
    : createQuarterView(quarter, hookFailure, setQuarter, actions);
  return (
    <App
      editor={editor}
      view={view}
      measurements={measurements}
      measurementView={measurements.view()}
      watchKrBlocks={actions.watchKrBlocks}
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
      open={actions.open}
      refresh={actions.load}
      openTask={actions.openTask}
      quarter={quarterView}
      openQuarter={actions.openQuarter}
      openSource={actions.openSource}
      openMeasurement={actions.openMeasurement}
      openAssistant={actions.openAssistant}
      assistantUnavailable={assistantUnavailable}
      wipeQuestion={renderWipe(wipeState, actions)}
      discard={actions.discard}
      create={(kind) => {
        actions.open(`${kind}:${newId()}`);
      }}
      back={actions.back}
      showJournal={actions.showJournal}
      showGoals={actions.showGoals}
      journal={renderJournal(section === 'journal', journalModel, journalReferences, actions)}
    />
  );
}
const root = document.getElementById('app');
if (root) render(<View />, root);
