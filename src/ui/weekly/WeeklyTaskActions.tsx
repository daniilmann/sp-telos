import { saveMessage } from '../../app/save-status';
import {
  canAct,
  weeklyReasonError,
  type WeeklyDirectAction,
  type WeeklyReasonAction,
} from '../../app/weekly-task-command';
import { offersWeeklyAction, type WeeklyDraftStatus } from '../../app/weekly-task-draft';
import { weeklyReasonFromDraft, type WeeklyReasonInput } from '../../app/weekly-task-input';
import type { WeeklyTaskOverviewView } from '../../app/weekly-task-overview';

type Row = WeeklyTaskOverviewView['groups']['backlog'][number];
type Action = WeeklyDirectAction | WeeklyReasonAction;

export interface WeeklyCommands {
  readonly inputs: ReadonlyMap<string, WeeklyReasonInput | undefined>;
  readonly inputErrors: ReadonlySet<string>;
  select(taskId: string, kind: Action, token: string): void;
  edit(taskId: string, input: WeeklyReasonInput, reason: string): void;
  apply(taskId: string, input: WeeklyReasonInput, token: string): void;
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

function weeklyStatusMessage(status: WeeklyDraftStatus): string {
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
    default:
      return saveMessage({ state: status.state });
  }
}

function ReasonForm({
  taskId,
  input,
  commands,
  token,
  canApply,
}: {
  readonly taskId: string;
  readonly input: WeeklyReasonInput;
  readonly commands: WeeklyCommands;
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
        if (canApply && token && !error) commands.apply(taskId, input, token);
      }}
    >
      <label>
        Фактическая причина
        <textarea
          value={input.reason}
          onInput={(event) => {
            commands.edit(taskId, input, event.currentTarget.value);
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

export function WeeklyTaskActions({
  row,
  weeklyStatuses,
  planWeekly,
  retryWeekly,
  weeklyCommands,
  actionsAvailable,
}: WeeklyActions & {
  readonly row: Row;
  readonly actionsAvailable?: boolean;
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
      {weeklyCommands && input && (
        <ReasonForm
          taskId={row.id}
          input={input}
          commands={weeklyCommands}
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
      {status && <AttemptStatus status={status} />}
    </>
  );
}

function AttemptStatus({ status }: { readonly status: WeeklyDraftStatus }) {
  const { removalFailed } = status;
  return (
    <>
      <p role="status">{weeklyStatusMessage(status)}</p>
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
