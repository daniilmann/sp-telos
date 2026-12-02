import type { AssistantKrDisplay } from '../../core/assistant-kr-display';
import { krHistoryStatus } from '../../ui/goals/KrHistory';
import { createRef } from 'preact';
import {
  projectQuarterSnapshot,
  type QuarterRoute,
  type QuarterViewModel,
} from '../../app/quarter-review';
import type { QuarterLabel } from '../../core/quarter-review';

export const quarterReviewTitle = 'Факты КР для закрытия квартала';

export interface QuarterReviewProps {
  readonly model: QuarterViewModel;
  readonly hookFailure: string;
  readonly onSelect: (key: string | null) => void;
  readonly onBack: () => void;
  readonly onClarify: (key: string) => void;
}

const enteredAt = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'short',
  timeStyle: 'short',
  hourCycle: 'h23',
});

function PeriodChoices({
  labels,
  onSelect,
}: {
  readonly labels: readonly QuarterLabel[];
  readonly onSelect: (key: string) => void;
}) {
  const periods = labels.filter(({ kind }) => kind === 'period');
  const references = labels.filter(({ kind }) => kind === 'reference');
  const buttons = (choices: readonly QuarterLabel[]) =>
    choices.map((label) => (
      <button
        class="quarter-text"
        type="button"
        key={label.key}
        onClick={() => {
          onSelect(label.key);
        }}
      >
        {label.label}
      </button>
    ));
  return (
    <div class="stack">
      <p>Выберите период для сверки фактов КР.</p>
      {periods.length > 0 && <div class="row">{buttons(periods)}</div>}
      {references.length > 0 && (
        <>
          <h3>Метки без года</h3>
          <div class="row">{buttons(references)}</div>
        </>
      )}
    </div>
  );
}

function ObjectiveFacts({
  item,
  onClarify,
  stale,
}: {
  readonly item: QuarterViewModel['objectives'][number];
  readonly onClarify: (() => void) | undefined;
  readonly stale: boolean;
}) {
  const id = `${item.key}-review-title`;
  return (
    <section class="card stack" aria-labelledby={id}>
      <h4 id={id}>{item.statement}</h4>
      <p>
        {item.annualGoalStatement
          ? `Годовая цель · ${item.annualGoalStatement}`
          : 'Годовая цель недоступна'}
        {' · '}
        <span class="quarter-text">{item.quarter}</span>
      </p>
      {onClarify && (
        <button type="button" onClick={onClarify}>
          Уточнить период
        </button>
      )}
      {item.emptyReason === 'partial' && <p>Данных о КР недостаточно.</p>}
      {item.emptyReason === 'absent' && !stale && <p>В текущих данных нет КР.</p>}
      {item.keyResults.map(({ key, statement, facts, emptyReason }) => (
        <div class="stack" key={key}>
          <h5>{statement}</h5>
          {facts.length > 0 && (
            <ul class="list">
              {facts.map((fact) => (
                <li key={fact.key}>
                  <div class="quarter-text">{fact.value}</div>
                  <time class="text-muted" dateTime={new Date(fact.at).toISOString()}>
                    {'confirmation' in fact ? krHistoryStatus[fact.confirmation] : 'Внесено'} ·{' '}
                    {enteredAt.format(fact.at)}
                  </time>
                </li>
              ))}
            </ul>
          )}
          {emptyReason === 'partial' && <p>Данных о фактах недостаточно.</p>}
          {emptyReason === 'absent' && !stale && <p>В текущих данных нет внесённых фактов.</p>}
        </div>
      ))}
    </section>
  );
}

function ReviewStatus({ model, hookFailure }: Pick<QuarterReviewProps, 'model' | 'hookFailure'>) {
  const { phase, incomplete, hasDeletedLinks } = model;
  return (
    <>
      {hookFailure && <p role="status">{hookFailure}</p>}
      {phase === 'loading' && <p role="status">Загрузка…</p>}
      {(phase === 'error' || phase === 'stale') && (
        <p class="callout callout--warning" role="status">
          Не удалось прочитать данные.
          {phase === 'stale' && ' Показаны ранее полученные данные.'}
        </p>
      )}
      {incomplete && (
        <p class="callout callout--warning" role="status">
          Данные неполны.
        </p>
      )}
      {model.protectedIncomplete && (
        <p role="status">Защищённые измерения прочитаны не полностью.</p>
      )}
      {hasDeletedLinks && <p class="callout callout--warning">Некоторые связи недоступны.</p>}
    </>
  );
}

export function QuarterReview({
  model,
  hookFailure,
  onSelect,
  onBack,
  onClarify,
}: QuarterReviewProps) {
  const heading = createRef<HTMLHeadingElement>();
  const { phase, selectedLabel, selection, labels, emptyReason, incomplete, objectives } = model;
  function choose(key: string | null) {
    heading.current?.focus();
    onSelect(key);
  }
  return (
    <section class="stack" aria-labelledby="quarter-review-title">
      <header class="page-header">
        <h2 id="quarter-review-title" tabIndex={-1} ref={heading}>
          {quarterReviewTitle}
        </h2>
        <button type="button" class="btn-text" onClick={onBack}>
          К списку
        </button>
      </header>
      {selectedLabel && (
        <header class="page-header">
          <h3 class="quarter-text">{selectedLabel.label}</h3>
          <button
            type="button"
            class="btn-text"
            onClick={() => {
              choose(null);
            }}
          >
            К выбору периода
          </button>
        </header>
      )}
      {selectedLabel?.kind === 'reference' && (
        <p class="callout callout--warning">
          Эти факты доступны только справочно. Уточните период для закрытия квартала.
        </p>
      )}
      <ReviewStatus model={model} hookFailure={hookFailure} />
      {selection === 'unselected' && labels.length > 0 && (
        <PeriodChoices labels={labels} onSelect={choose} />
      )}
      {phase === 'ready' && selection === 'unselected' && emptyReason === 'absent' && (
        <p>Нет доступных кварталов.</p>
      )}
      {phase === 'ready' && selection === 'unavailable' && (
        <p>
          {incomplete
            ? 'Выбранный период временно недоступен.'
            : 'Выбранный период сейчас недоступен.'}
        </p>
      )}
      {objectives.map((item) => (
        <ObjectiveFacts
          key={item.key}
          item={item}
          stale={phase === 'stale'}
          onClarify={
            selectedLabel?.kind === 'reference' && phase === 'ready'
              ? () => {
                  onClarify(item.key);
                }
              : undefined
          }
        />
      ))}
    </section>
  );
}

export function createQuarterView(
  route: QuarterRoute,
  protection: AssistantKrDisplay | undefined,
  hookFailure: string,
  update: (select: (route: QuarterRoute) => QuarterRoute) => void,
  actions: {
    readonly closeQuarter: () => void;
    readonly clarifyQuarter: QuarterReviewProps['onClarify'];
  },
): QuarterReviewProps | undefined {
  if (route.screen !== 'quarter') return undefined;
  return {
    onBack: actions.closeQuarter,
    onClarify: actions.clarifyQuarter,
    model: projectQuarterSnapshot(route.read, route.selection.key, protection),
    hookFailure,
    onSelect(key) {
      update((current) =>
        current.screen === 'quarter'
          ? { ...current, selection: { kind: 'explicit', key } }
          : current,
      );
    },
  };
}
