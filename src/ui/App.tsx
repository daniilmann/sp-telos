import type { DraftWipeChoice, DraftWipeView } from '../app/draft-wipe';
import { linkedKind } from '../app/linked-editor-intent';
import type { GoalEditor } from '../app/goal-editor';
import type { WatchKrBlocks } from '../app/kr-blocks';
import type { KrValueEditor, listKrValueDrafts } from '../app/kr-values';
import type { GoalRecord } from '../core/goals';
import type { LinkedReferences } from '../app/initiative-task-links';
import { LinkForm, LinkLists } from './links/LinkForms';
import { ReferenceChoices, type ReferenceOptions } from './links/ReferencePicker';
import { GoalForm, kindLabels, type FormProps, type GoalRecords } from './goals/GoalForm';
import { KrValues } from './goals/KrValues';
import type { ComponentChildren } from 'preact';
import {
  QuarterReview,
  quarterReviewTitle,
  type QuarterReviewProps,
} from './reviews/QuarterReview';

export interface ViewActions {
  readonly load: () => void;
  readonly openQuarter: () => void;
  readonly closeQuarter: () => void;
  readonly clarifyQuarter: (key: string) => void;
  readonly open: (key: string) => void;
  readonly openSource: (source: string) => void;
  readonly discard: (key: string) => void;
  readonly openMeasurement: (key: string, krKey: string) => void;
  readonly openAssistant: ((krRef?: string) => void) | undefined;
  readonly watchKrBlocks: WatchKrBlocks | undefined;
  readonly back: (choice?: Parameters<GoalEditor['leave']>[0]) => void;
  readonly answerWipe: (choice: DraftWipeChoice, question: DraftWipeView) => void;
  readonly retryWipe: () => void;
  readonly showJournal: () => void;
  readonly journalBack: (choice?: Parameters<GoalEditor['leave']>[0]) => void;
  readonly showGoals: () => void;
}

interface AppProps {
  readonly editor: GoalEditor;
  readonly view: ReturnType<GoalEditor['view']>;
  readonly measurements: KrValueEditor;
  readonly measurementView: ReturnType<KrValueEditor['view']>;
  readonly watchKrBlocks: WatchKrBlocks | undefined;
  readonly measurementDrafts: Awaited<ReturnType<typeof listKrValueDrafts>>;
  readonly openMeasurement: (key: string, krKey: string) => void;
  readonly openAssistant: ((krRef?: string) => void) | undefined;
  readonly assistantUnavailable: boolean;
  readonly wipeQuestion?: ComponentChildren;
  readonly records: GoalRecords;
  readonly links: LinkedReferences;
  readonly refresh: () => void;
  readonly quarter: Omit<QuarterReviewProps, 'watchKrBlocks'> | undefined;
  readonly openQuarter: () => void;
  readonly openSource: (source: string) => void;
  readonly discard: (key: string) => void;
  readonly draftKeys: readonly string[];
  readonly readOnly: string | undefined;
  readonly message: string;
  readonly open: (key: string) => void;
  readonly create: (kind: GoalRecord['kind']) => void;
  readonly back: (choice?: Parameters<GoalEditor['leave']>[0]) => void;
  readonly showJournal: () => void;
  readonly showGoals: () => void;
  readonly journal: ComponentChildren;
}

export function App({
  editor,
  view,
  measurements,
  measurementView,
  watchKrBlocks,
  measurementDrafts,
  openMeasurement,
  openAssistant,
  assistantUnavailable,
  wipeQuestion,
  records,
  links,
  refresh,
  quarter,
  openQuarter,
  openSource,
  discard,
  draftKeys,
  readOnly,
  message,
  open,
  create,
  back,
  showJournal,
  showGoals,
  journal,
}: Readonly<AppProps>) {
  if (journal)
    return (
      <main class="page stack" lang="ru">
        <nav aria-label="Разделы Telos">
          <button type="button" class="btn-text" onClick={showGoals}>
            Цели и результаты
          </button>
        </nav>
        {wipeQuestion}
        {journal}
      </main>
    );
  const kind = linkedKind(view.key);
  const restoreOptions = kind === 'initiative' ? links.projects : links.tasks;
  const draftActions = {
    view,
    back,
    retryDraft: () => void editor.retryDraftRemoval(),
    resolveDraft: (choice: Parameters<GoalEditor['resolveDraft']>[0], target?: string) =>
      void editor.resolveDraft(choice, target),
  };
  const measurementCard =
    measurementView.key === view.key && measurementView.ready ? (
      <KrValues
        editor={measurements}
        view={measurementView}
        openAssistant={openAssistant}
        watchKrBlocks={watchKrBlocks}
      />
    ) : undefined;
  const form = {
    view,
    input: editor.input,
    save: () => void editor.save(),
    retry: () => void editor.retry(),
    back,
    draftActions: (
      <DraftActions {...draftActions} moveOptions={kind ? restoreOptions : undefined} />
    ),
  };
  const standaloneMeasurement =
    measurementCard && !measurementView.live && measurementView.draftKey;
  const goalForm = standaloneMeasurement ? (
    <section class="stack">
      <header class="page-header">
        <h2>Черновик измерения</h2>
        <button
          type="button"
          class="btn-text"
          onClick={() => {
            back();
          }}
        >
          К списку
        </button>
      </header>
      {form.draftActions}
      {measurementCard}
    </section>
  ) : (
    <GoalForm {...form} records={records} spheres={links.tags} measurements={measurementCard} />
  );
  const selectedForm = kind ? <LinkForm {...form} links={links} /> : goalForm;
  const review = view.key ? undefined : quarter;
  const detail = review ? (
    <QuarterReview {...review} watchKrBlocks={watchKrBlocks} />
  ) : (
    selectedForm
  );
  return (
    <main class="page stack" lang="ru">
      <nav aria-label="Разделы Telos">
        <button type="button" class="btn-text" onClick={showJournal}>
          Дневник
        </button>
      </nav>
      <header class="page-header">
        <h1>Цели и результаты</h1>
        <button type="button" class="btn-text" onClick={refresh}>
          Обновить
        </button>
      </header>
      {wipeQuestion}
      {!review && message && <p role="status">{message}</p>}
      {!review && assistantUnavailable && <p role="status">Ассистент недоступен.</p>}
      {!review && readOnly && readOnly !== view.message && (
        <p class="callout callout--warning">{readOnly}</p>
      )}
      {view.key || review ? (
        detail
      ) : (
        <div class="stack">
          <div class="row">
            <button type="button" onClick={openQuarter}>
              {quarterReviewTitle}
            </button>
            {openAssistant && (
              <button
                type="button"
                onClick={() => {
                  openAssistant();
                }}
              >
                Ассистент
              </button>
            )}
          </div>
          {Object.entries(kindLabels).map(([kind, label]) => {
            const recordKind = asKind(kind);
            if (!recordKind) return null;
            const localKeys = draftKeys.filter((key) => key.startsWith(`${kind}:`));
            const rows = Object.entries(records).flatMap(([key, record]) =>
              record?.kind === kind ? [[key, record] as const] : [],
            );
            const unlisted = localKeys.filter((key) => !records[key]);
            return (
              <section key={kind} class="stack">
                <header class="page-header">
                  <h2>{label.plural}</h2>
                  <button
                    type="button"
                    disabled={Boolean(readOnly) || message === 'Загрузка…'}
                    onClick={() => {
                      create(recordKind);
                    }}
                  >
                    Создать
                  </button>
                </header>
                <ul class="list">
                  {rows.map(([key, record]) => (
                    <li class="list-item" key={key}>
                      <button
                        type="button"
                        class="btn-text"
                        onClick={() => {
                          open(key);
                        }}
                      >
                        {record.statement}
                      </button>
                      {record.status === 'closed' && <span class="text-muted">Закрыто</span>}
                      {localKeys.includes(key) && <span class="text-muted">Есть черновик</span>}
                    </li>
                  ))}
                  {unlisted.map((key) => (
                    <li class="list-item" key={key}>
                      <button
                        type="button"
                        onClick={() => {
                          open(key);
                        }}
                      >
                        Продолжить черновик
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
          {measurementDrafts.length > 0 && (
            <section class="stack">
              <h2>Несохранённые измерения</h2>
              <ul class="list">
                {measurementDrafts.map(({ key, krKey, value }) => (
                  <li class="list-item" key={key}>
                    <button
                      type="button"
                      class="btn-text"
                      onClick={() => {
                        openMeasurement(key, krKey);
                      }}
                    >
                      {records[krKey]?.statement
                        ? `Черновик измерения — ${records[krKey].statement}`
                        : 'Открыть черновик измерения'}
                    </button>
                    {!records[krKey] && (
                      <span class="text-muted">Ключевой результат недоступен</span>
                    )}
                    {value && (
                      <span class="text-muted">
                        {value.slice(0, 80)}
                        {value.length > 80 && '…'}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}
          <LinkLists {...{ links, open, openSource, discard }} />
        </div>
      )}
    </main>
  );
}

function asKind(value: string): GoalRecord['kind'] | undefined {
  if (value === 'annual-goal' || value === 'objective' || value === 'kr') return value;
  return undefined;
}

const draftLabels = {
  'keep-draft': 'Применить мой черновик к текущей версии',
  'use-saved': 'Открыть сохранённую версию',
  'discard-draft': 'Удалить черновик',
  'restore-as-new': 'Восстановить как новую запись',
};

const leaveLabels = {
  retry: 'Повторить сохранение черновика',
  stay: 'Остаться',
  discard: 'Уйти без черновика',
};

function DraftActions({
  view,
  retryDraft,
  resolveDraft,
  moveOptions,
  back,
}: Readonly<Pick<FormProps, 'view' | 'back'>> & {
  readonly retryDraft: () => void;
  readonly resolveDraft: (
    choice: Parameters<GoalEditor['resolveDraft']>[0],
    target?: string,
  ) => void;
  readonly moveOptions: ReferenceOptions | undefined;
}) {
  const { wipe, draftChoices, leaveChoices, draftMessage, busy } = view;
  return (
    <>
      {draftMessage && (
        <div class="callout callout--warning" role="status">
          <p>{draftMessage}</p>
          <button type="button" onClick={retryDraft}>
            Повторить операцию с черновиком
          </button>
        </div>
      )}
      {leaveChoices && (
        <div class="row">
          {leaveChoices.map((choice) => (
            <button
              type="button"
              key={choice}
              onClick={() => {
                back(choice);
              }}
            >
              {leaveLabels[choice]}
            </button>
          ))}
        </div>
      )}
      {draftChoices && !wipe && (
        <div class="callout callout--warning">
          <p>
            {draftChoices.includes('restore-as-new')
              ? 'Запись удалена или отсутствует в сохранённых данных.'
              : 'Сохранённая версия изменилась после создания черновика.'}
          </p>
          <div class="row">
            {draftChoices
              .filter((choice) => choice !== 'restore-as-new' || !moveOptions)
              .map((choice) => (
                <button
                  type="button"
                  key={choice}
                  disabled={busy}
                  onClick={() => {
                    resolveDraft(choice);
                  }}
                >
                  {draftLabels[choice]}
                </button>
              ))}
          </div>
          {moveOptions && draftChoices.includes('restore-as-new') && (
            <form
              class="row"
              onSubmit={(event) => {
                event.preventDefault();
                const target = new FormData(event.currentTarget).get('target');
                if (typeof target === 'string' && target) resolveDraft('restore-as-new', target);
              }}
            >
              <label class="field">
                <span>Другой объект</span>
                <select name="target" required disabled={busy || view.readOnly}>
                  <option value="">Выберите объект</option>
                  <ReferenceChoices options={moveOptions} />
                </select>
              </label>
              <button type="submit" disabled={busy || view.readOnly}>
                {draftLabels['restore-as-new']}
              </button>
            </form>
          )}
        </div>
      )}
    </>
  );
}
