import { saveMessage } from '../../app/save-status';
import { canPlan, type WeeklyDraftStatus } from '../../app/weekly-task-draft';
import type { OverviewWeek, WeeklyTaskOverviewView } from '../../app/weekly-task-overview';

type Row = WeeklyTaskOverviewView['groups']['backlog'][number];

export interface WeeklyActions {
  readonly weeklyStatuses: ReadonlyMap<
    string,
    { readonly status: WeeklyDraftStatus; readonly removalFailed?: true }
  >;
  readonly planWeekly: ((taskId: string) => void) | undefined;
  readonly retryWeekly: ((taskId: string) => void) | undefined;
}

interface TaskActions extends WeeklyActions {
  readonly openTask: (taskId: string) => void;
  readonly openSource: (source: string) => void;
}

function weeklyStatusMessage(status: WeeklyDraftStatus): string {
  switch (status.state) {
    case 'changed':
      return 'Неделя или состояние задачи изменились. Проверьте текущий недельный обзор.';
    case 'rejected':
      return 'Запрос отклонён. Проверьте текущий недельный обзор.';
    case 'superseded':
      return 'Изменение заменено';
    case 'waiting':
      return 'Ожидается актуальная неделя и доступность планирования.';
    case 'saved':
      return saveMessage(status);
    default:
      return saveMessage({ state: status.state });
  }
}

function offersPlan(status: WeeklyDraftStatus | undefined, hasDraft: boolean): boolean {
  switch (status?.state) {
    case undefined:
      return !hasDraft;
    case 'waiting':
    case 'changed':
    case 'rejected':
    case 'saved':
    case 'superseded':
      return true;
    case 'unknown':
      return !status.checking && !status.draftError && !status.retryOnly;
    default:
      return false;
  }
}

function WeeklyPlan({
  row,
  weeklyStatuses,
  planWeekly,
  retryWeekly,
}: WeeklyActions & { readonly row: Row }) {
  const { status, removalFailed } = weeklyStatuses.get(row.id) ?? {};
  const state = status?.state;
  const planAvailable = planWeekly && !row.stale && canPlan(row.actionRow);
  const retry =
    retryWeekly &&
    (removalFailed ||
      state === 'retry' ||
      (status?.state === 'unknown' && !status.checking) ||
      (!state && row.draft));
  const plan = planAvailable && offersPlan(status, Boolean(row.draft));
  return (
    <>
      {plan && (
        <button
          type="button"
          onClick={() => {
            planWeekly(row.id);
          }}
        >
          В план на эту неделю
        </button>
      )}
      {retry && (
        <button
          type="button"
          onClick={() => {
            retryWeekly(row.id);
          }}
        >
          Повторить
        </button>
      )}
      {status && <p role="status">{weeklyStatusMessage(status)}</p>}
      {(removalFailed || (status?.state === 'unknown' && status.draftError)) && (
        <p class="callout callout--warning" role="status">
          {removalFailed
            ? 'Не удалось удалить локальный черновик.'
            : 'Не удалось обработать локальный черновик.'}
        </p>
      )}
    </>
  );
}

const groups = [
  ['backlog', 'Бэклог'],
  ['planned', 'Запланированы'],
  ['closed', 'Закрыты'],
  ['cancelled', 'Отменены'],
] as const;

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
  const { id, title, archived, deadline, deadlineAt, priority, lastReturn, cancellation } = row;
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
        {priority !== undefined && <p>Приоритет: {priority}</p>}
        {lastReturn && (
          <p>
            Возврат: <time dateTime={lastReturn.endDate}>{lastReturn.endDate}</time>
            {lastReturn.certainty === 'provisional' && (
              <span class="text-muted" role="status">
                {' (предварительно)'}
              </span>
            )}
            {lastReturn.reason && <> · {lastReturn.reason}</>}
          </p>
        )}
        {cancellation && <p>Причина отмены: {cancellation.reason}</p>}
        {row.cancellationUnknown && <p>Причина отмены неизвестна.</p>}
        {row.lastAdjustment && <p>Причина снятия с плана: {row.lastAdjustment.reason}</p>}
        {row.links && <TaskLinks links={row.links} />}
        {row.stale && <p class="text-muted">Данные задачи требуют обновления.</p>}
        {row.draft && <p class="callout callout--warning">Есть локальный недельный черновик.</p>}
        <WeeklyPlan row={row} {...weekly} />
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
  const planWeekly =
    view?.week && !view.readError && !view.readOnlyReason ? actions.planWeekly : undefined;
  const rowActions = { ...actions, planWeekly };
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
    </section>
  );
}
