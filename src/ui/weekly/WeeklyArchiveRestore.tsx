import { useRef, useState } from 'preact/hooks';
import { canRestoreArchive } from '../../app/weekly-task-command';
import type { WeeklyArchiveRestoreSelection } from '../../app/weekly-task-restore';

type Selection = WeeklyArchiveRestoreSelection;

export interface WeeklyArchiveRestoreCommands {
  readRestore(taskId: string): Promise<Selection | undefined>;
  applyRestore(target: Selection['target']): Promise<'rejected' | undefined>;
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
  const [feedback, setFeedback] = useState<'history' | 'changed' | 'unavailable'>();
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
      if (current.participants.length > 1) {
        setFeedback('history');
        return;
      }
      if ((await commands.applyRestore(current.target)) === 'rejected') {
        const fresh = await readSelection();
        if (fresh) setFeedback(fresh.participants.length > 1 ? 'history' : 'changed');
      }
    } finally {
      inFlightRef.current = false;
      setBusy(false);
    }
  }

  const onClick = () => {
    void choose();
  };
  return (
    <>
      {mayStart && (
        <button type="button" disabled={busy} onClick={onClick}>
          Открыть снова
        </button>
      )}
      {feedback === 'history' && (
        <p role="status">Восстановите дерево задач в Истории приложения.</p>
      )}
      {feedback === 'changed' && (
        <p role="status">Данные восстановления изменились. Проверьте текущий недельный обзор.</p>
      )}
      {feedback === 'unavailable' && (
        <p role="status">Актуальные данные восстановления недоступны.</p>
      )}
    </>
  );
}
