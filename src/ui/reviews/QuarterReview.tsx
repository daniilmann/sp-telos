import { createRef } from 'preact';
import type { QuarterGroups, QuarterLabel, QuarterObjective } from '../../core/quarter-review';

export const quarterReviewTitle = 'Факты КР для закрытия квартала';

export interface QuarterReviewProps {
  readonly groups: QuarterGroups | undefined;
  readonly selected: QuarterLabel | null;
  readonly onSelect: (label: QuarterLabel | null) => void;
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
  readonly onSelect: (label: QuarterLabel) => void;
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
          onSelect(label);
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
  complete,
}: {
  readonly item: QuarterObjective;
  readonly onClarify: (() => void) | undefined;
  readonly complete: boolean;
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
      {complete && item.keyResults.length === 0 && <p>В текущих данных нет КР.</p>}
      {item.keyResults.map(({ key, statement, facts }) => (
        <div class="stack" key={key}>
          <h5>{statement}</h5>
          {facts.length > 0 ? (
            <ul class="list">
              {facts.map(({ key: factKey, value, at }) => (
                <li key={factKey}>
                  <div class="quarter-text">{value}</div>
                  <time class="text-muted" dateTime={new Date(at).toISOString()}>
                    Внесено · {enteredAt.format(at)}
                  </time>
                </li>
              ))}
            </ul>
          ) : (
            complete && <p>В текущих данных нет внесённых фактов.</p>
          )}
        </div>
      ))}
    </section>
  );
}

export function QuarterReview({
  groups,
  selected,
  onSelect,
  onBack,
  onClarify,
}: QuarterReviewProps) {
  const heading = createRef<HTMLHeadingElement>();
  function choose(label: QuarterLabel | null) {
    heading.current?.focus();
    onSelect(label);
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
      {selected && (
        <header class="page-header">
          <h3 class="quarter-text">{selected.label}</h3>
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
      {selected?.kind === 'reference' && (
        <p class="callout callout--warning">
          Эти факты доступны только справочно. Уточните период для закрытия квартала.
        </p>
      )}
      {groups?.hasUnknownLinks && <p class="callout callout--warning">Данные неполны.</p>}
      {groups?.hasDeletedLinks && (
        <p class="callout callout--warning">Некоторые связи недоступны.</p>
      )}
      {groups ? (
        <>
          {!selected && groups.labels.length > 0 && (
            <PeriodChoices labels={groups.labels} onSelect={choose} />
          )}
          {!selected && groups.labels.length === 0 && !groups.hasUnknownLinks && (
            <p>Нет доступных кварталов.</p>
          )}
          {selected && !groups.selectedExists && <p>Выбранный период сейчас недоступен.</p>}
          {groups.objectives.map((item) => (
            <ObjectiveFacts
              key={item.key}
              item={item}
              complete={!groups.hasUnknownLinks}
              onClarify={
                selected?.kind === 'reference'
                  ? () => {
                      onClarify(item.key);
                    }
                  : undefined
              }
            />
          ))}
        </>
      ) : (
        <p role="status">Загрузка…</p>
      )}
    </section>
  );
}
