import { useState } from 'preact/hooks';
import { canSetReturnReason, weeklyReasonError } from '../../app/weekly-task-command';
import {
  parkedReturnReasons,
  parkReturnReason,
  type WeeklyReasonInput,
} from '../../app/weekly-task-input';
import type { WeeklyTaskOverviewView } from '../../app/weekly-task-overview';
import type { WeeklyCommands } from './WeeklyTaskActions';

type Row = WeeklyTaskOverviewView['groups']['backlog'][number];
const reasonLabels = {
  unplan: 'Снять с плана',
  cancel: 'Отменить задачу',
  setReturnReason: 'Сохранить',
} as const;

export function ReasonForm({
  taskId,
  input,
  commands,
  draft,
  token,
  canApply,
  close,
  returnChanged,
}: {
  readonly taskId: string;
  readonly input: WeeklyReasonInput;
  readonly commands: WeeklyCommands;
  readonly draft: Row['draft'];
  readonly token: string | undefined;
  readonly canApply: boolean;
  readonly close?: () => void;
  readonly returnChanged?: boolean;
}) {
  const error = weeklyReasonError(input.reason);
  const changed = returnChanged ?? (token !== undefined && token !== input.expectedToken);
  const returnReason = input.kind === 'setReturnReason';
  const submitLabel =
    changed && !returnReason ? 'Применить к текущему состоянию' : reasonLabels[input.kind];
  return (
    <form
      class="stack"
      onSubmit={(event) => {
        event.preventDefault();
        if (canApply && token && !error) commands.apply(taskId, input, token, draft);
      }}
    >
      <label>
        {returnReason ? `Фактическая причина возврата за ${input.endDate}` : 'Фактическая причина'}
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
          {returnReason
            ? 'Возврат или состояние задачи изменились. Выберите актуальный возврат для записи.'
            : 'Состояние задачи изменилось. Проверьте текущую строку перед применением причины.'}
        </p>
      )}
      {input.reason && error && <p role="status">{error}</p>}
      {commands.inputErrors.has(taskId) && (
        <p role="status">Не удалось сохранить введённую причину локально.</p>
      )}
      <button type="submit" disabled={!canApply || !token || Boolean(error)}>
        {submitLabel}
      </button>
      {close && (
        <button type="button" onClick={close}>
          Закрыть ввод
        </button>
      )}
    </form>
  );
}

export function ReturnReason({
  row,
  actionRow,
  commands,
  input,
  mayStart,
  draftsPending,
}: {
  readonly row: Row;
  readonly actionRow: Row['actionRow'];
  readonly commands: WeeklyCommands | undefined;
  readonly input: WeeklyReasonInput | undefined;
  readonly mayStart: boolean;
  readonly draftsPending: boolean | undefined;
}) {
  const [dismissed, setDismissed] = useState<string>();
  const { id, lastReturn, draft } = row;
  const selected = input?.kind === 'setReturnReason' ? input : undefined;
  const shown = selected?.id === dismissed ? undefined : selected;
  const matches = shown && shown.assignmentId === lastReturn?.assignmentId;
  const token = actionRow?.lifecycleToken;
  const isCurrent = matches && shown.expectedToken === token;
  const parked = parkReturnReason(
    commands?.parkedReasons.get(id) ?? parkedReturnReasons(draft),
    shown ? undefined : selected,
    shown,
  );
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
      {commands &&
        !draftsPending &&
        lastReturn &&
        canSetReturnReason(actionRow, lastReturn) &&
        !isCurrent && (
          <button
            type="button"
            onClick={() => {
              setDismissed(undefined);
              commands.selectReturnReason(id, lastReturn.assignmentId, actionRow.lifecycleToken);
            }}
          >
            {lastReturn.reason ? 'Изменить причину возврата' : 'Указать причину возврата'}
          </button>
        )}
      {commands && shown && (
        <ReasonForm
          taskId={id}
          input={shown}
          commands={commands}
          draft={draft}
          token={token}
          returnChanged={!matches || (token !== undefined && !isCurrent)}
          canApply={Boolean(isCurrent && canSetReturnReason(actionRow, lastReturn) && mayStart)}
          close={() => {
            setDismissed(shown.id);
          }}
        />
      )}
      {parked.map(({ assignmentId, endDate, reason }) => (
        <details key={assignmentId}>
          <summary>Черновик причины возврата за {endDate}</summary>
          <label>
            Причина возврата за {endDate}
            <textarea readOnly value={reason} />
          </label>
        </details>
      ))}
    </>
  );
}
