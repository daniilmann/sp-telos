import { weeklyReasonError } from '../../app/weekly-task-command';
import {
  parkedReturnReasons,
  parkReturnReason,
  type ReturnReasonInput,
  type WeeklyReasonInput,
} from '../../app/weekly-task-input';
import type { WeeklyTaskOverviewView } from '../../app/weekly-task-overview';
import type { WeeklyCommands } from './WeeklyTaskActions';

type Row = WeeklyTaskOverviewView['groups']['backlog'][number];
const reasonLabels = {
  unplan: 'Снять с плана',
  cancel: 'Отменить задачу',
} as const;

export function ReasonForm({
  taskId,
  input,
  commands,
  draft,
  token,
  canApply,
}: {
  readonly taskId: string;
  readonly input: Exclude<WeeklyReasonInput, ReturnReasonInput>;
  readonly commands: WeeklyCommands;
  readonly draft: Row['draft'];
  readonly token: string | undefined;
  readonly canApply: boolean;
}) {
  const error = weeklyReasonError(input.reason);
  const changed = token !== undefined && token !== input.expectedToken;
  const submitLabel = changed ? 'Применить к текущему состоянию' : reasonLabels[input.kind];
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
        {submitLabel}
      </button>
    </form>
  );
}

export function ReturnDetails({
  row,
  commands,
  input,
}: {
  readonly row: Row;
  readonly commands: WeeklyCommands | undefined;
  readonly input: WeeklyReasonInput | undefined;
}) {
  const { id, lastReturn, draft } = row;
  const parked = commands?.parkedReasons.get(id) ?? parkedReturnReasons(draft);
  return (
    <>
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
      {parkReturnReason(parked, input, undefined).map(({ assignmentId, endDate, reason }) => (
        <details key={assignmentId}>
          <summary>Черновик причины возврата за {endDate}</summary>
          <p style={{ whiteSpace: 'pre-wrap' }}>{reason}</p>
        </details>
      ))}
    </>
  );
}
