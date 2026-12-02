import type { OverviewWeek, WeeklyTaskOverviewView } from '../../app/weekly-task-overview';
import type { WeeklyReasonInput } from '../../app/weekly-task-input';

type Row = WeeklyTaskOverviewView['groups']['backlog'][number];

import { WeeklyTaskActions, type WeeklyActions } from './WeeklyTaskActions';

export type { WeeklyActions } from './WeeklyTaskActions';

interface TaskActions extends WeeklyActions {
  readonly actionsAvailable?: boolean;
  readonly draftsPending?: boolean;
  readonly returnReasonLoading?: boolean;
  readonly priorityDraftsLoading?: ReadonlySet<string> | undefined;
  readonly openTask: (taskId: string) => void;
  readonly openSource: (source: string) => void;
}

const groups = [
  ['backlog', 'Бэклог'],
  ['planned', 'Запланированы'],
  ['closed', 'Закрыты'],
  ['cancelled', 'Отменены'],
] as const;

const detachedReasonLabels = { cancel: 'Причина отмены', unplan: 'Причина снятия с плана' };

function detachedReasonLabel(input: WeeklyReasonInput): string {
  return input.kind === 'setReturnReason'
    ? `Причина возврата за ${input.endDate}`
    : detachedReasonLabels[input.kind];
}

function Week({ week }: { readonly week: OverviewWeek }) {
  const date = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeZone: week.zone });
  const start = new Date(week.startUtc);
  return (
    <p>
      Неделя с <time dateTime={start.toISOString()}>{date.format(start)}</time> · Граница{' '}
      <time dateTime={week.endDate}>{week.endDate}</time> ({week.zone})
      {(week.timeStatus === 'localEstimate' || week.timeStatus === 'crossesWeekBoundary') && (
        <span class="text-muted" role="status">
          {' · Предварительная граница'}
        </span>
      )}
    </p>
  );
}

function Deadline({
  day,
  at,
}: {
  readonly day: string | undefined;
  readonly at: number | undefined;
}) {
  if (at !== undefined) {
    const date = new Date(at);
    const format = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'short' });
    return <time dateTime={date.toISOString()}>{format.format(date)}</time>;
  }
  return day ? <time dateTime={day}>{day}</time> : null;
}

function TaskLinks({ links }: { readonly links: NonNullable<Row['links']> }) {
  const { sphere, initiative, directKrs } = links;
  return (
    <>
      {sphere && <p>Сфера: {sphere.title}</p>}
      {initiative && <p>Инициатива: {initiative.title}</p>}
      {directKrs && directKrs.length > 0 && (
        <p>Прямые KR: {directKrs.map(({ title }) => title).join(', ')}</p>
      )}
    </>
  );
}

function TaskRow({ row, openTask, openSource, ...weekly }: TaskActions & { readonly row: Row }) {
  const { id, title, archived, deadline, deadlineAt, cancellation } = row;
  return (
    <li class="list-item">
      <div class="stack">
        <div class="row">
          {archived || row.stale || row.taskUnavailable ? (
            <span>{title}</span>
          ) : (
            <button
              type="button"
              class="btn-text"
              onClick={() => {
                openTask(id);
              }}
            >
              {title}
            </button>
          )}
          {archived && <span class="text-muted">Архив</span>}
          <button
            type="button"
            class="btn-text"
            onClick={() => {
              openSource(`task:${id}`);
            }}
          >
            Связи задачи
          </button>
        </div>
        {(deadline !== undefined || deadlineAt !== undefined) && (
          <p>
            Срок: <Deadline {...{ day: deadline, at: deadlineAt }} />
          </p>
        )}
        {cancellation && <p>Причина отмены: {cancellation.reason}</p>}
        {row.cancellationUnknown && <p>Причина отмены неизвестна.</p>}
        {row.lastAdjustment && <p>Причина снятия с плана: {row.lastAdjustment.reason}</p>}
        {row.links && <TaskLinks links={row.links} />}
        {row.stale && <p class="text-muted">Данные задачи требуют обновления.</p>}
        {row.draft && <p class="callout callout--warning">Есть локальный недельный черновик.</p>}
        <WeeklyTaskActions
          row={row}
          {...weekly}
          priorityLoading={weekly.priorityDraftsLoading?.has(id) ?? false}
        />
      </div>
    </li>
  );
}

function TaskRows({ rows, ...actions }: TaskActions & { readonly rows: readonly Row[] }) {
  if (rows.length === 0) return <p class="text-muted">Нет задач.</p>;
  return (
    <ul class="list">
      {rows.map((row) => (
        <TaskRow key={row.id} row={row} {...actions} />
      ))}
    </ul>
  );
}

export function WeeklyTaskOverview({
  view,
  ...actions
}: TaskActions & { readonly view: WeeklyTaskOverviewView | undefined }) {
  const actionsAvailable = Boolean(view?.week && !view.readError && !view.readOnlyReason);
  const planWeekly = actionsAvailable ? actions.planWeekly : undefined;
  const rowActions = {
    ...actions,
    planWeekly,
    actionsAvailable,
    draftsPending: !!view?.draftsPending,
    returnReasonLoading: !!view?.draftsPending && !view.draftsRefreshing,
    priorityDraftsLoading: view?.priorityDraftsLoading,
  };
  return (
    <section class="stack" aria-labelledby="weekly-task-heading">
      <h2 id="weekly-task-heading">Недельный обзор</h2>
      {!view && <p role="status">Загрузка недельного обзора…</p>}
      {view?.readError && (
        <p class="callout callout--warning" role="status">
          {view.readError}
        </p>
      )}
      {view?.draftError && (
        <p class="callout callout--warning" role="status">
          {view.draftError}
        </p>
      )}
      {view?.readOnlyReason && <p class="text-muted">{view.readOnlyReason}</p>}
      {view?.week && <Week week={view.week} />}
      {view?.activeComplete === false && <p>Доступна только часть активных задач.</p>}
      {view?.archiveComplete === false && <p>Доступна только часть архива.</p>}
      {view?.legacyRows && (
        <>
          <p class="text-muted">Полнота архива неизвестна.</p>
          <TaskRows rows={view.legacyRows} {...rowActions} />
        </>
      )}
      {view?.activeComplete !== undefined &&
        groups.map(([state, title]) => (
          <section key={state} class="stack" aria-labelledby={`weekly-${state}`}>
            <h3 id={`weekly-${state}`}>{title}</h3>
            <TaskRows rows={view.groups[state]} {...rowActions} />
          </section>
        ))}
      {view?.detachedReasons && (
        <section class="stack" aria-labelledby="weekly-local-drafts">
          <h3 id="weekly-local-drafts">Локальные недельные черновики</h3>
          <ul class="list">
            {view.detachedReasons.map(({ taskId, input }) => (
              <li key={`${taskId}:${input.id}`} class="list-item stack">
                <strong>{taskId}</strong>
                <div>{detachedReasonLabel(input)}</div>
                <p style={{ whiteSpace: 'pre-wrap' }}>{input.reason}</p>
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}
