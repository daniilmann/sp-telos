import { useMemo, useState } from 'preact/hooks';
import type { createWeeklyTaskDraft, WeeklyDraftStatus } from '../../app/weekly-task-draft';
import type { ReturnReasonInput, WeeklyReasonInput } from '../../app/weekly-task-input';
import type { weeklyOverviewTarget } from '../../app/weekly-task-overview';
import type { WeeklyArchiveRestoreCommands } from './WeeklyArchiveRestore';
import type { WeeklyCommands } from './WeeklyTaskActions';

export function bindWeeklyCommands(
  draft: ReturnType<typeof createWeeklyTaskDraft>,
  currentTarget: (taskId: string, token: string) => ReturnType<typeof weeklyOverviewTarget>,
  isEditorOpen: () => boolean,
  archive: WeeklyArchiveRestoreCommands,
): Omit<WeeklyCommands, 'inputs' | 'inputErrors' | 'parkedReasons'> {
  return {
    ...archive,
    select(taskId, kind, token) {
      const target = currentTarget(taskId, token);
      if (target) void draft.select(target, kind, target.draft);
    },
    async selectReturnReason(taskId, assignmentId, token) {
      const target = currentTarget(taskId, token);
      return target ? draft.selectReturnReason(target, assignmentId) : false;
    },
    edit(taskId, input, reason, stored) {
      if (!isEditorOpen()) void draft.editReason(taskId, input, reason, stored);
    },
    apply(taskId, input, token, stored) {
      const target = currentTarget(taskId, token);
      if (target) void draft.applyReason(target, input, stored);
    },
    setPriority(taskId, priority, token, priorityToken) {
      const target = currentTarget(taskId, token);
      if (target) void draft.setPriority(target, priority, priorityToken);
    },
  };
}

export function useWeeklyTaskState() {
  const [statuses, setStatuses] = useState<
    ReadonlyMap<string, { readonly status: WeeklyDraftStatus }>
  >(new Map());
  const [inputs, setInputs] = useState<ReadonlyMap<string, WeeklyReasonInput | undefined>>(
    new Map(),
  );
  const [inputErrors, setInputErrors] = useState<ReadonlySet<string>>(new Set());
  const [parkedReasons, setParkedReasons] = useState<
    ReadonlyMap<string, readonly ReturnReasonInput[]>
  >(new Map());
  const events = useMemo(
    () => ({
      onStatus(status: WeeklyDraftStatus) {
        setStatuses((previous) => new Map(previous).set(status.taskId, { status }));
      },
      onInput(
        taskId: string,
        input: WeeklyReasonInput | undefined,
        parked: readonly ReturnReasonInput[],
      ) {
        setInputs((previous) => new Map(previous).set(taskId, input));
        setParkedReasons((previous) => new Map(previous).set(taskId, parked));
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
  return { statuses, forms: { inputs, inputErrors, parkedReasons }, events };
}
