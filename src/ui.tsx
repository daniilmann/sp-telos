// Entry of ui.js (iframe).
import type { PluginHooks } from '@super-productivity/plugin-api';
import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { goalRecords, recordAt } from './app/commands';
import type { DraftWipeChoice, DraftWipeView } from './app/draft-wipe';
import { createGoalEditor, type GoalEditor } from './app/goal-editor';
import { createJournalEditor, type JournalViewState } from './app/journal-editor';
import { journalReferenceOptions } from './app/journal-model';
import { createKrValueEditor, type KrValueEditor } from './app/kr-values';
import {
  projectQuarterSnapshot,
  settleQuarterRoute,
  type QuarterReadOutcome,
  type QuarterRoute,
} from './app/quarter-review';
import { isRecordKeyOfKind, WIPE_KEY } from './core/records';
import type { BaseReferences } from './platform/base-references';
import { draftWipeFor } from './platform/draft-wipe';
import { createHostFacade, newId, now } from './platform/facade';
import { createJournalHost } from './platform/journal-drafts';
import { createViewData, emptyLinks, type ViewData } from './ui-data';
import { App } from './ui/App';
import { DraftWipeQuestion } from './ui/DraftWipeQuestion';
import { JournalView } from './ui/journal/JournalView';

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
  readonly answerWipe: (choice: DraftWipeChoice, question: DraftWipeView) => void;
  readonly retryWipe: () => void;
  readonly showJournal: () => void;
  readonly journalBack: (choice?: Parameters<GoalEditor['leave']>[0]) => void;
  readonly showGoals: () => void;
}

function View() {
  const [data, setData] = useState<ViewData>();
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
    let rawCompleted = 0;
    let seenWipe: string | undefined;
    let quarterOpen = false;
    let routeBoundary = 0;
    let returnToQuarter = false;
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

    const host = createHostFacade();
    const viewData = createViewData({
      host,
      drafts,
      wipe,
      active: viewActive,
      setData,
      setLinks,
      setMessage,
    });
    const { facade, publish, readWipe } = viewData;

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
      setQuarter((route) => settleQuarterRoute(route, outcome, replaced));
    }

    function load(initial = false) {
      return viewData.load({ editor, measurements, quarterRoute, observeQuarterRead }, initial);
    }

    function quarterRoute() {
      const fromQuarter = quarterOpen;
      const boundary = routeBoundary;
      return { fromQuarter, sameRoute: () => routeBoundary === boundary };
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
      returnToQuarter = false;
      closeQuarter();
      journalVisible = true;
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

    function openQuarter() {
      if (editor.view().key || quarterOpen) return;
      quarterOpen = true;
      const stamp = (routeBoundary = viewData.readNumber);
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
      routeBoundary = viewData.readNumber;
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
    void load(true);
    const draftWatch = setInterval(() => {
      for (const draftEditor of [editor, measurements]) void draftEditor.checkDraft();
      if (journalVisible) void journal.checkAccess(journalHost.probeSyncReady);
    }, 500);
    return () => {
      active = false;
      clearInterval(draftWatch);
      measurements.close();
      editor.close();
      journal.close();
    };
  }, []);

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
      wipeQuestion={
        wipeState && (
          <DraftWipeQuestion {...wipeState} answer={actions.answerWipe} retry={actions.retryWipe} />
        )
      }
      discard={actions.discard}
      create={(kind) => {
        open(`${kind}:${newId()}`);
      }}
      back={actions.back}
      showJournal={actions.showJournal}
      showGoals={actions.showGoals}
      journal={
        section === 'journal' &&
        journalModel && (
          <JournalView
            editor={journalModel.editor}
            view={journalModel.view}
            references={journalReferenceOptions(journalModel.view.snapshot, journalReferences)}
            refresh={actions.load}
            leave={actions.journalBack}
          />
        )
      }
    />
  );
}

const root = document.getElementById('app');
if (root) render(<View />, root);
