import { canonicalJson, isObject } from '../core/records';
import { matchesExactDraft, type Draft, type WeeklyDraftStore } from '../platform/draft-store';
import { newId, now } from '../platform/facade';
import {
  isReasonAction,
  type WeeklyReasonAction,
  type WeeklyReturnFact,
} from './weekly-task-command';

interface ReasonFields {
  readonly id: string;
  readonly revision: string;
  readonly expectedToken: string;
  readonly reason: string;
}

export type ReturnReasonInput = ReasonFields & {
  readonly kind: 'setReturnReason';
  readonly assignmentId: string;
  readonly endDate: string;
};

export type WeeklyReasonInput =
  | (ReasonFields & { readonly kind: WeeklyReasonAction })
  | ReturnReasonInput;

interface Form {
  input: WeeklyReasonInput | undefined;
  stored: Draft | undefined;
  parked: readonly ReturnReasonInput[];
}

export const weeklyDraftPrefix = 'weekly:';

export function weeklyDraftKey(taskId: string): string {
  return weeklyDraftPrefix + taskId;
}

export function sameWeeklyInput(
  first: WeeklyReasonInput | undefined,
  second: WeeklyReasonInput | undefined,
): boolean {
  return canonicalJson(first) === canonicalJson(second);
}

export function weeklyReasonFromDraft(draft: Draft | undefined): WeeklyReasonInput | undefined {
  if (!draft) return;
  const { input, inputId, inputRevision, inputEndDate, intent } = draft.fields;
  const reason = input ?? intent;
  if (!isObject(reason)) return;
  return readReasonInput(
    reason,
    input === undefined ? { id: inputId, revision: inputRevision, endDate: inputEndDate } : reason,
  );
}

function readReasonInput(
  { kind, expectedToken, reason, assignmentId }: Record<string, unknown>,
  { id, revision, endDate }: Record<string, unknown>,
): WeeklyReasonInput | undefined {
  if (
    typeof id !== 'string' ||
    !id ||
    typeof revision !== 'string' ||
    !revision ||
    typeof expectedToken !== 'string' ||
    typeof reason !== 'string'
  )
    return;
  const fields = { id, revision, expectedToken, reason };
  if (isReasonAction(kind)) return { ...fields, kind };
  if (
    kind === 'setReturnReason' &&
    typeof assignmentId === 'string' &&
    assignmentId &&
    typeof endDate === 'string'
  ) {
    return { ...fields, kind, assignmentId, endDate };
  }
}

export function parkedReturnReasons(draft?: Draft): readonly ReturnReasonInput[] {
  const stored = draft?.fields.parkedReturnReasons;
  if (!Array.isArray(stored)) return [];
  return (stored as unknown[]).flatMap((entry) => {
    const input = isObject(entry) && readReasonInput(entry, entry);
    return input && input.kind === 'setReturnReason' ? [input] : [];
  });
}

export function parkReturnReason(
  parked: readonly ReturnReasonInput[],
  previous: WeeklyReasonInput | undefined,
  selected: WeeklyReasonInput | undefined,
): readonly ReturnReasonInput[] {
  const byAssignment = new Map(parked.map((input) => [input.assignmentId, input]));
  if (
    previous?.kind === 'setReturnReason' &&
    previous.reason &&
    !byAssignment.has(previous.assignmentId)
  ) {
    byAssignment.set(previous.assignmentId, previous);
  }
  if (selected?.kind === 'setReturnReason') byAssignment.delete(selected.assignmentId);
  return [...byAssignment.values()];
}

export function createWeeklyDraftWrites() {
  const tails = new Map<string, Promise<unknown>>();
  return function write<T>(taskId: string, work: () => Promise<T>): Promise<T> {
    const previous = tails.get(taskId);
    const next = previous ? previous.then(work, work) : work();
    tails.set(taskId, next);
    function release() {
      if (tails.get(taskId) === next) tails.delete(taskId);
    }
    void next.then(release, release);
    return next;
  };
}

export function createWeeklyReasonInputs(
  drafts: WeeklyDraftStore,
  write: ReturnType<typeof createWeeklyDraftWrites>,
  publish: (
    taskId: string,
    input: WeeklyReasonInput | undefined,
    parked: readonly ReturnReasonInput[],
  ) => void,
  onCommit: (taskId: string, previous: Draft | undefined, next: Draft) => void,
  onWrite: (taskId: string, saved: boolean, stillEditing: boolean) => void,
) {
  const forms = new Map<string, Form>();

  function show(taskId: string, form: Form) {
    publish(taskId, form.input, form.parked);
  }

  function open(
    taskId: string,
    kind: WeeklyReasonInput['kind'],
    expectedToken: string,
    draft?: Draft,
    fact?: WeeklyReturnFact,
  ) {
    const previous = forms.get(taskId);
    const stored = previous ? previous.stored : draft;
    const storedInput = weeklyReasonFromDraft(stored);
    const parked = previous?.parked ?? parkedReturnReasons(stored);
    const existing = [previous?.input, storedInput, ...parked].find(
      (input) =>
        input?.kind === kind &&
        (input.kind !== 'setReturnReason' || input.assignmentId === fact?.assignmentId),
    );
    const fresh = () => ({ id: newId(), revision: newId(), expectedToken, reason: '' });
    let input: WeeklyReasonInput;
    if (kind === 'setReturnReason') {
      if (!fact) return;
      input =
        existing?.expectedToken === expectedToken
          ? existing
          : {
              ...fresh(),
              kind,
              assignmentId: fact.assignmentId,
              endDate: fact.endDate,
              reason: existing?.reason ?? fact.reason ?? '',
            };
    } else {
      input = existing ?? { ...fresh(), kind };
    }
    const form = previous ?? { input, stored, parked };
    form.parked = parkReturnReason(parked, previous?.input ?? storedInput, input);
    form.input = input;
    forms.set(taskId, form);
    show(taskId, form);
  }

  function edit(taskId: string, shown: WeeklyReasonInput, reason: string, draft?: Draft) {
    const form = forms.get(taskId) ?? {
      input: shown,
      stored: draft,
      parked: parkedReturnReasons(draft),
    };
    if (form.input?.id !== shown.id || form.input.reason === reason) return;
    const input = { ...form.input, revision: newId(), reason };
    form.input = input;
    forms.set(taskId, form);
    show(taskId, form);
    return write(taskId, async () => {
      const isEditing = () =>
        form.input === input || (input.kind === 'setReturnReason' && form.parked.includes(input));
      if (!isEditing()) return;
      const key = weeklyDraftKey(taskId);
      await drafts.waitForWeeklyRemoval(key);
      const { failed, value } = await drafts.read(key);
      if (!isEditing()) return;
      const fields: Record<string, unknown> = { ...value?.fields, input };
      const parked = parkReturnReason(form.parked, weeklyReasonFromDraft(value), input);
      if (parked.length > 0) fields.parkedReturnReasons = parked;
      else delete fields.parkedReturnReasons;
      const replacement = {
        fields,
        baseVer: input.expectedToken,
        at: now(),
      };
      const saved =
        !failed &&
        sameRecord(value, form.stored) &&
        (await drafts.claimWeekly(key, replacement, value));
      if (saved) {
        form.stored = replacement;
        onCommit(taskId, value, replacement);
      }
      onWrite(taskId, saved, forms.get(taskId)?.input === input);
    });
  }

  function committed(taskId: string, requested: WeeklyReasonInput, draft: Draft) {
    const stored = weeklyReasonFromDraft(draft);
    const form = forms.get(taskId);
    if (!form || !stored || form.input?.id !== requested.id) return;
    form.stored = draft;
    if (form.input === requested && stored.expectedToken !== requested.expectedToken) {
      form.input = stored;
      show(taskId, form);
    }
  }

  function rebase(taskId: string, previous: Draft | undefined, next?: Draft) {
    const form = forms.get(taskId);
    if (form && sameRecord(form.stored, previous)) form.stored = next;
  }

  function removed(taskId: string, draft: Draft) {
    const previous = weeklyReasonFromDraft(draft);
    if (!previous) return;
    const form = forms.get(taskId);
    if (form && !sameWeeklyInput(form.input, previous)) return;
    if (form?.parked.length) {
      form.input = undefined;
      show(taskId, form);
    } else {
      forms.delete(taskId);
      publish(taskId, undefined, parkedReturnReasons(draft));
    }
  }

  return {
    open,
    edit,
    committed,
    rebase,
    removed,
    current: (taskId: string) => forms.get(taskId)?.input,
    parked: (taskId: string) => forms.get(taskId)?.parked,
    canClaim(
      taskId: string,
      shown: WeeklyReasonInput,
      draft: Draft | undefined,
      displayed: Draft | undefined,
    ): boolean {
      const form = forms.get(taskId);
      return form
        ? sameWeeklyInput(form.input, shown) && sameRecord(form.stored, draft)
        : sameWeeklyInput(shown, weeklyReasonFromDraft(displayed)) && sameRecord(displayed, draft);
    },
  };
}

function sameRecord(first: Draft | undefined, second: Draft | undefined): boolean {
  return first === undefined ? second === undefined : matchesExactDraft(second, first);
}
