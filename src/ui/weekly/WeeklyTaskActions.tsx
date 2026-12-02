import { saveMessage } from '../../app/save-status';
import {
  canAct,
  isManualIntent,
  isReasonAction,
  isWeeklyPriority,
  weeklyReasonError,
  type WeeklyDirectAction,
  type WeeklyPriority,
  type WeeklyReasonAction,
} from '../../app/weekly-task-command';
import { offersWeeklyAction, type WeeklyDraftStatus } from '../../app/weekly-task-draft';
import { weeklyReasonFromDraft, type WeeklyReasonInput } from '../../app/weekly-task-input';
import type { WeeklyTaskOverviewView } from '../../app/weekly-task-overview';
import { WeeklyArchiveRestore, type WeeklyArchiveRestoreCommands } from './WeeklyArchiveRestore';

type Row = WeeklyTaskOverviewView['groups']['backlog'][number];
type Action = WeeklyDirectAction | WeeklyReasonAction;

export interface WeeklyCommands extends WeeklyArchiveRestoreCommands {
  readonly inputs: ReadonlyMap<string, WeeklyReasonInput | undefined>;
  readonly inputErrors: ReadonlySet<string>;
  select(taskId: string, kind: Action, token: string): void;
  edit(taskId: string, input: WeeklyReasonInput, reason: string, draft?: Row['draft']): void;
  apply(taskId: string, input: WeeklyReasonInput, token: string, draft?: Row['draft']): void;
  setPriority(taskId: string, priority: WeeklyPriority, token: string, priorityToken: string): void;
}

export interface WeeklyActions {
  readonly weeklyStatuses: ReadonlyMap<string, { readonly status: WeeklyDraftStatus }>;
  readonly planWeekly: ((taskId: string) => void) | undefined;
  readonly retryWeekly: ((taskId: string) => void) | undefined;
  readonly weeklyCommands?: WeeklyCommands;
}

const actions = [
  ['close', 'Завершить'],
  ['reopen', 'Открыть снова'],
  ['unplan', 'Снять с плана'],
  ['cancel', 'Отменить задачу'],
] as const satisfies readonly (readonly [Action, string])[];
const reasonLabels = { unplan: 'Снять с плана', cancel: 'Отменить задачу' } as const;

function weeklyStatusMessage(status: WeeklyDraftStatus): string | undefined {
  switch (status.state) {
    case 'changed':
      return 'Неделя или состояние задачи изменились. Проверьте текущий недельный обзор.';
    case 'rejected':
      return 'Запрос отклонён. Проверьте текущий недельный обзор.';
    case 'superseded':
      return 'Изменение заменено';
    case 'waiting':
      return 'Ожидаются актуальные данные для действия.';
    case 'saved':
      return saveMessage(status);
    case 'settled':
      return;
    default:
      return saveMessage({ state: status.state });
  }
}

function ReasonForm({
  taskId,
  input,
  commands,
  draft,
  token,
  canApply,
}: {
  readonly taskId: string;
  readonly input: WeeklyReasonInput;
  readonly commands: WeeklyCommands;
  readonly draft: Row['draft'];
  readonly token: string | undefined;
  readonly canApply: boolean;
}) {
  const error = weeklyReasonError(input.reason);
  const changed = token !== undefined && token !== input.expectedToken;
  return (
    <form
      class="stack"
      onSubmit={(event) => {
        event.preventDefault();
        if (canApply && token && !error) commands.apply(taskId, input, token, draft);
      }}
    >
      <label>
        Фактическая причина
        <textarea
          value={input.reason}
          onInput={(event) => {
            commands.edit(taskId, input, event.currentTarget.value, draft);
          }}
        />
      </label>
      {input.kind === 'cancel' && <p>Нужно ли сообщить кому-то об изменении обязательств?</p>}
      {changed && (
        <p role="status">
          Состояние задачи изменилось. Проверьте текущую строку перед применением причины.
        </p>
      )}
      {input.reason && error && <p role="status">{error}</p>}
      {commands.inputErrors.has(taskId) && (
        <p role="status">Не удалось сохранить введённую причину локально.</p>
      )}
      <button type="submit" disabled={!canApply || !token || Boolean(error)}>
        {changed ? 'Применить к текущему состоянию' : reasonLabels[input.kind]}
      </button>
    </form>
  );
}

function offersReasonApplication(
  status: WeeklyDraftStatus | undefined,
  mayStart: boolean,
  token: string,
  input: WeeklyReasonInput,
): boolean {
  return (
    mayStart ||
    (token !== input.expectedToken &&
      (status?.state === 'retry' ||
        (status?.state === 'unknown' && !status.checking && !status.draftError)))
  );
}

function PriorityField({
  row,
  actionRow,
  commands,
  disabled,
  loading,
  state,
}: {
  readonly row: Row;
  readonly actionRow: Row['actionRow'];
  readonly commands: WeeklyCommands | undefined;
  readonly disabled: boolean;
  readonly loading: boolean;
  readonly state: WeeklyDraftStatus['state'] | undefined;
}) {
  const { priority } = row;
  if (!commands || !canAct(actionRow, 'setPriority') || !actionRow.priorityToken) {
    return priority === undefined ? null : <p>Приоритет: {priority}</p>;
  }
  const { lifecycleToken, priorityToken } = actionRow;
  const id = `weekly-priority-${row.id}`;
  const intent = row.draft?.fields.intent;
  const canReapply =
    state === 'unknown' && isManualIntent(intent, row.id) && intent.kind === 'setPriority';
  const apply = (value: WeeklyPriority) => {
    commands.setPriority(row.id, value, lifecycleToken, priorityToken);
  };
  return (
    <div class="field">
      <label htmlFor={id}>Приоритет</label>
      <select
        id={id}
        value={priority ?? ''}
        disabled={disabled || loading}
        onChange={(event) => {
          const value = event.currentTarget.value;
          const next = value === '' ? null : Number(value);
          if (isWeeklyPriority(next) && next !== (priority ?? null)) {
            apply(next);
          }
        }}
      >
        <option value="">Без приоритета</option>
        <option value="1">1</option>
        <option value="2">2</option>
        <option value="3">3</option>
      </select>
      {loading && <p role="status">Загрузка черновика приоритета…</p>}
      {canReapply && !disabled && !loading && (
        <button
          type="button"
          onClick={() => {
            apply(priority ?? null);
          }}
        >
          Применить текущий приоритет
        </button>
      )}
    </div>
  );
}

export function WeeklyTaskActions({
  row,
  weeklyStatuses,
  planWeekly,
  retryWeekly,
  weeklyCommands,
  actionsAvailable,
  draftsPending,
  priorityLoading,
}: WeeklyActions & {
  readonly row: Row;
  readonly actionsAvailable?: boolean;
  readonly draftsPending?: boolean;
  readonly priorityLoading: boolean;
}) {
  const { status } = weeklyStatuses.get(row.id) ?? {};
  const state = status?.state;
  const actionRow = actionsAvailable && !row.stale ? row.actionRow : undefined;
  const hasIntent = row.draft?.fields.intent !== undefined;
  const mayStart = offersWeeklyAction(status, hasIntent);
  const retry =
    retryWeekly &&
    (status?.removalFailed
      ? status.removalRetryAvailable
      : state === 'retry' ||
        (status?.state === 'unknown' && !status.checking) ||
        (!state && hasIntent));
  const plan = planWeekly && !row.stale && canAct(row.actionRow, 'plan') && mayStart;
  const input = weeklyCommands?.inputs.has(row.id)
    ? weeklyCommands.inputs.get(row.id)
    : weeklyReasonFromDraft(row.draft);
  return (
    <>
      <PriorityField
        row={row}
        actionRow={actionRow}
        commands={weeklyCommands}
        disabled={!mayStart}
        loading={priorityLoading}
        state={state}
      />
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
      {weeklyCommands &&
        actionRow &&
        mayStart &&
        actions.map(
          ([kind, label]) =>
            kind !== input?.kind &&
            (!draftsPending || !isReasonAction(kind)) &&
            canAct(actionRow, kind) && (
              <button
                key={kind}
                type="button"
                onClick={() => {
                  weeklyCommands.select(row.id, kind, actionRow.lifecycleToken);
                }}
              >
                {label}
              </button>
            ),
        )}
      <WeeklyArchiveRestore row={actionRow} commands={weeklyCommands} mayStart={mayStart} />
      {weeklyCommands && input && (
        <ReasonForm
          taskId={row.id}
          input={input}
          commands={weeklyCommands}
          draft={row.draft}
          token={actionRow?.lifecycleToken}
          canApply={
            canAct(actionRow, input.kind) &&
            offersReasonApplication(status, mayStart, actionRow.lifecycleToken, input)
          }
        />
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
      {status && <AttemptStatus status={status} priorityToken={actionRow?.priorityToken} />}
    </>
  );
}

function AttemptStatus({
  status,
  priorityToken,
}: {
  readonly status: WeeklyDraftStatus;
  readonly priorityToken: string | undefined;
}) {
  const { removalFailed } = status;
  const message =
    status.state === 'saved' &&
    status.priorityToken !== undefined &&
    status.priorityToken !== priorityToken
      ? undefined
      : weeklyStatusMessage(status);
  return (
    <>
      {message && <p role="status">{message}</p>}
      {(removalFailed || (status.state === 'unknown' && status.draftError)) && (
        <p class="callout callout--warning" role="status">
          {removalFailed
            ? 'Не удалось удалить локальный черновик.'
            : 'Не удалось обработать локальный черновик.'}
        </p>
      )}
    </>
  );
}
