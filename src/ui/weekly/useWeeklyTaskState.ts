import { useMemo, useState } from 'preact/hooks';
import type { WeeklyDraftStatus } from '../../app/weekly-task-draft';
import type { WeeklyReasonInput } from '../../app/weekly-task-input';

export function useWeeklyTaskState() {
  const [statuses, setStatuses] = useState<
    ReadonlyMap<string, { readonly status: WeeklyDraftStatus }>
  >(new Map());
  const [inputs, setInputs] = useState<ReadonlyMap<string, WeeklyReasonInput | undefined>>(
    new Map(),
  );
  const [inputErrors, setInputErrors] = useState<ReadonlySet<string>>(new Set());
  const events = useMemo(
    () => ({
      onStatus(status: WeeklyDraftStatus) {
        setStatuses((previous) => new Map(previous).set(status.taskId, { status }));
      },
      onInput(taskId: string, input: WeeklyReasonInput | undefined) {
        setInputs((previous) => new Map(previous).set(taskId, input));
      },
      onInputWrite(taskId: string, saved: boolean) {
        setInputErrors((previous) => {
          const errors = new Set(previous);
          if (saved) errors.delete(taskId);
          else errors.add(taskId);
          return errors;
        });
      },
      clearStatuses() {
        setStatuses(new Map());
      },
    }),
    [],
  );
  return { statuses, forms: { inputs, inputErrors }, events };
}
