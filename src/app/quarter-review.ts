import {
  projectQuarterReview,
  quarterLabel,
  type QuarterKeyResult,
  type QuarterLabel,
  type QuarterObjective,
} from '../core/quarter-review';
import type { ReadSnapshot } from '../platform/facade';

export type QuarterReadOutcome =
  | { readonly stamp: number; readonly kind: 'received'; readonly snapshot: ReadSnapshot }
  | { readonly stamp: number; readonly kind: 'rejected' };

export type QuarterReadState =
  | { readonly stamp: number; readonly kind: 'loading' }
  | Extract<QuarterReadOutcome, { kind: 'received' }>
  | { readonly stamp: number; readonly kind: 'rejected'; readonly snapshot?: ReadSnapshot };

type EmptyReason = 'absent' | 'partial';
type ReviewKeyResult = QuarterKeyResult & { readonly emptyReason?: EmptyReason };
type ReviewObjective = Omit<QuarterObjective, 'keyResults'> & {
  readonly keyResults: readonly ReviewKeyResult[];
  readonly emptyReason?: EmptyReason;
};

export interface QuarterViewModel {
  readonly phase: 'loading' | 'ready' | 'error' | 'stale';
  readonly labels: readonly QuarterLabel[];
  readonly selected: string | null;
  readonly selectedLabel: QuarterLabel | null;
  readonly selection: 'unselected' | 'present' | 'unavailable';
  readonly objectives: readonly ReviewObjective[];
  readonly incomplete: boolean;
  readonly hasDeletedLinks: boolean;
  readonly emptyReason?: EmptyReason;
}

export function settleQuarterRead(
  state: QuarterReadState,
  event: QuarterReadOutcome,
): QuarterReadState {
  if (event.stamp <= state.stamp) return state;
  if (event.kind === 'received') return event;
  const snapshot = state.kind === 'loading' ? undefined : state.snapshot;
  return snapshot ? { ...event, snapshot } : event;
}

export function projectQuarterSnapshot(
  state: QuarterReadState,
  selected: string | null,
): QuarterViewModel {
  const selectedLabel = selected === null ? null : quarterLabel(selected);
  const snapshot = state.kind === 'loading' ? undefined : state.snapshot;
  if (!snapshot) {
    return {
      phase: state.kind === 'loading' ? 'loading' : 'error',
      labels: [],
      selected,
      selectedLabel,
      selection: selected === null ? 'unselected' : 'unavailable',
      objectives: [],
      incomplete: false,
      hasDeletedLinks: false,
    };
  }

  const { labels, selectedExists, objectives, hasUnknownLinks, hasDeletedLinks } =
    projectQuarterReview(snapshot.entries, selected);
  const incomplete = Boolean(
    snapshot.readOnlyReason || snapshot.unreadKeys?.length || hasUnknownLinks,
  );
  const emptyReason = incomplete ? 'partial' : 'absent';
  const availability = selectedExists ? 'present' : 'unavailable';
  return {
    phase: state.kind === 'received' ? 'ready' : 'stale',
    labels,
    selected,
    selectedLabel,
    selection: selected === null ? 'unselected' : availability,
    objectives: objectives.map((objective) => ({
      ...objective,
      ...(objective.keyResults.length === 0 && { emptyReason }),
      keyResults: objective.keyResults.map((result) =>
        result.facts.length === 0 ? { ...result, emptyReason } : result,
      ),
    })),
    incomplete,
    hasDeletedLinks,
    ...(labels.length === 0 && { emptyReason }),
  };
}
