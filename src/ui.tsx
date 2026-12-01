// Entry of ui.js (iframe).
import type { PluginHooks } from '@super-productivity/plugin-api';
import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { goalRecords, recordAt } from './app/commands';
import type { DraftWipeChoice, DraftWipeView } from './app/draft-wipe';
import { createGoalEditor, type GoalEditor } from './app/goal-editor';
import { resolveLinkedReferences, type LinkedReferences } from './app/initiative-task-links';
import { createJournalEditor, type JournalViewState } from './app/journal-editor';
import { journalReferenceOptions } from './app/journal-model';
import { createKrValueEditor, listKrValueDrafts, type KrValueEditor } from './app/kr-values';
import { isRecordKeyOfKind, JOURNAL_ENTRY_PREFIX, WIPE_KEY } from './core/records';
import type { BaseReferences } from './platform/base-references';
import { draftWipeFor } from './platform/draft-wipe';
import { createDraftStore } from './platform/draft-store';
import {
  createHostFacade,
  enumerationTimeout,
  readJournalWipe,
  newId,
  now,
  type EditorFacade,
  type ReadSnapshot,
} from './platform/facade';
import { send } from './platform/iframe-messaging';
import { createJournalHost } from './platform/journal-drafts';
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

  useEffect(() => {
    let active = true;
    const viewActive = () => active;
    let readNumber = 0;
    let selection = 0;
    let displayed = 0;
    let hookFailure = '';
    let journalVisible = false;
    let goToJournal = false;
    let goToGoals = false;
    let referenceRead = 0;
    const stamps = new WeakMap<ReadSnapshot, number>();
    let wipeRead = 0;
    let observedWipeRead = 0;
    let observedWipe: string | undefined;
    const journalHost = createJournalHost(PluginAPI);
    const drafts = journalHost.hasProfileApi ? journalHost.drafts : createDraftStore();
    const wipe = draftWipeFor(drafts, {
      observedByView: true,
      active: viewActive,
      include: (key) => journalHost.hasProfileApi || !key.startsWith(JOURNAL_ENTRY_PREFIX),
      protectedKey: (key) => journal.protectsDraft(key),
      onChange() {
        if (active) setWipeState({ view: wipe.view(), keys: wipe.keys() });
      },
      onRemoved(key, draft) {
        if (!active) return;
        journal.forgetWipedDraft(key, draft);
        editor.forgetWipedDraft(key);
        const measurement = measurements.view();
        if (measurement.draftKey === key) void measurements.open(measurement.key);
      },
    });

    async function observeWipe(stamp: number, version: string | undefined) {
      if (active && stamp >= observedWipeRead) {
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
    const host = createHostFacade();
    const facade: EditorFacade = {
      ...host,
      apply: (plan, onIncomplete) =>
        send({ cmd: 'apply', plan }, onIncomplete ? { onIncomplete } : undefined),
      async read(keys?: readonly string[]) {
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
        const [result, reason] = await Promise.all([host.read(keys), compatibility]);
        const readOnlyReason =
          [result.readOnlyReason, reason].find((issue) => issue && issue !== enumerationTimeout) ??
          result.readOnlyReason ??
          reason;
        const snapshot = readOnlyReason ? { ...result, readOnlyReason } : result;
        stamps.set(snapshot, stamp);
        await observeWipe(wipeStamp, recordAt(result, WIPE_KEY)?.ver);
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
    const journal = createJournalEditor({
      ...journalHost,
      facade: { ...journalHost.facade, readWipe },
      wipeBlocks: (expected) => expected !== observedWipe || wipe.view().phase !== 'idle',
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

    async function publish(snapshot: ReadSnapshot) {
      const stamp = stamps.get(snapshot) ?? 0;
      const latest = () => active && stamp >= displayed;
      const listed = await drafts.list();
      const measurementDrafts = await listKrValueDrafts(drafts, listed.keys);
      if (!latest()) return;
      displayed = stamp;
      setData({ snapshot, draftKeys: listed.keys, measurementDrafts });
      setMessage(listed.failed ? 'Не удалось прочитать список черновиков.' : hookFailure);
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

    async function load(initial = false) {
      try {
        const key = editor.view().key;
        const updateOpen = editor.beginRefresh();
        const updateMeasurements = measurements.beginRefresh();
        const draftKey = measurements.view().draftKey;
        const result = await facade.read([...(key ? [key] : []), ...(draftKey ? [draftKey] : [])]);
        const [listed] = await Promise.all([
          publish(result),
          updateOpen(result),
          updateMeasurements(result),
        ]);
        if (initial && listed && result.readOnlyReason === enumerationTimeout) void load();
      } catch {
        if (active) setMessage('Не удалось прочитать данные.');
      }
    }

    function refresh() {
      if (!active) return;
      if (journalVisible) {
        const requested = ++referenceRead;
        void journal.refresh();
        void host.readBaseReferences(['tasks']).then((references) => {
          if (active && requested === referenceRead) setJournalReferences(references);
        });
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
        if (left) measurements.close();
        else if (choice === 'stay') measurements.pause(false);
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
      void editor.checkDraft();
      void measurements.checkDraft();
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
      message={message}
      open={open}
      refresh={actions.load}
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
