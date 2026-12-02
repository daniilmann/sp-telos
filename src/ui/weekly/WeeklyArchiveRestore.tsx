import { useRef, useState } from 'preact/hooks';
import { canRestoreArchive } from '../../app/weekly-task-command';
import type { WeeklyArchiveRestoreSelection } from '../../app/weekly-task-restore';

type Selection = WeeklyArchiveRestoreSelection;

export interface WeeklyArchiveRestoreCommands {
  readRestore(taskId: string): Promise<Selection | undefined>;
  applyRestore(target: Selection['target']): Promise<'rejected' | undefined>;
}

const stateLabels = {
  backlog: 'Бэклог',
  planned: 'Запланирована',
  closed: 'Закрыта',
  cancelled: 'Отменена',
} as const;

function RestoreParticipants({ selection }: { readonly selection: Selection }) {
  return (
    <ul class="list">
      {selection.participants.map(({ taskId, title, state, active, young, old }) => (
        <li key={taskId}>
          <strong>{title ?? taskId}</strong>
          <div>
            {active === 'set' ? 'Восстановить' : 'Оставить активной'} · {stateLabels[state]}
            {young === 'remove' && ' · Убрать из недавнего архива'}
            {old === 'remove' && ' · Убрать из старого архива'}
          </div>
        </li>
      ))}
    </ul>
  );
}

function sameSelection(shown: Selection, current: Selection): boolean {
  return (
    shown.target.restoreToken === current.target.restoreToken &&
    shown.target.row.lifecycleToken === current.target.row.lifecycleToken &&
    shown.participants.length === current.participants.length &&
    shown.participants.every(({ taskId, title, state, active, young, old }, index) => {
      const participant = current.participants[index];
      return (
        taskId === participant?.taskId &&
        (title === undefined || title === participant.title) &&
        state === participant.state &&
        active === participant.active &&
        young === participant.young &&
        old === participant.old
      );
    })
  );
}

export function WeeklyArchiveRestore({
  row,
  commands,
  mayStart,
}: {
  readonly row: Parameters<typeof canRestoreArchive>[0];
  readonly commands: WeeklyArchiveRestoreCommands | undefined;
  readonly mayStart: boolean;
}) {
  if (commands && canRestoreArchive(row)) {
    return <RestoreAction taskId={row.taskId} commands={commands} mayStart={mayStart} />;
  }
}

function RestoreAction({
  taskId,
  commands,
  mayStart,
}: {
  readonly taskId: string;
  readonly commands: WeeklyArchiveRestoreCommands;
  readonly mayStart: boolean;
}) {
  const [shown, setShown] = useState<Selection>();
  const [feedback, setFeedback] = useState<'changed' | 'unavailable'>();
  const [busy, setBusy] = useState(false);
  const inFlightRef = useRef(false);

  async function readSelection() {
    const current = await commands.readRestore(taskId).catch(() => undefined);
    if (!current) setFeedback('unavailable');
    return current;
  }

  async function choose() {
    if (!mayStart || inFlightRef.current) return;
    inFlightRef.current = true;
    setBusy(true);
    setFeedback(undefined);
    try {
      const current = await readSelection();
      if (!current) return;
      if (shown ? !sameSelection(shown, current) : current.participants.length > 1) {
        setShown(current);
        if (shown) setFeedback('changed');
        return;
      }
      if ((await commands.applyRestore(current.target)) === 'rejected') {
        const fresh = await readSelection();
        if (fresh) {
          setShown(fresh);
          if (!sameSelection(current, fresh)) setFeedback('changed');
        }
      }
    } finally {
      inFlightRef.current = false;
      setBusy(false);
    }
  }

  const onClick = () => {
    void choose();
  };
  const disabled = !mayStart || busy;
  return (
    <>
      {shown ? (
        <section class="stack" aria-label="Состав задач для восстановления">
          <RestoreParticipants selection={shown} />
          <button type="button" disabled={disabled} onClick={onClick}>
            Применить
          </button>
        </section>
      ) : (
        mayStart && (
          <button type="button" disabled={disabled} onClick={onClick}>
            Открыть снова
          </button>
        )
      )}
      {feedback === 'changed' && (
        <p role="status">Данные восстановления изменились. Проверьте текущий состав задач.</p>
      )}
      {feedback === 'unavailable' && (
        <p role="status">Актуальные данные восстановления недоступны.</p>
      )}
    </>
  );
}
