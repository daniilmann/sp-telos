import type { AssistantKrDisplayProjection } from '../core/assistant-kr-display';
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

type QuarterSelection =
  | { readonly kind: 'pending'; readonly key: null }
  | { readonly kind: 'resolved' | 'explicit'; readonly key: string | null };

export type QuarterRoute =
  | { readonly screen: 'list'; readonly selected: string | null }
  | {
      readonly screen: 'quarter';
      readonly selection: QuarterSelection;
      readonly read: QuarterReadState;
    };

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
  readonly protectedIncomplete?: boolean;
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

export function settleQuarterRoute(
  route: QuarterRoute,
  outcome: QuarterReadOutcome,
  replaced: boolean,
): QuarterRoute {
  if (route.screen === 'list') return replaced ? { ...route, selected: null } : route;
  const read = settleQuarterRead(route.read, outcome);
  if (read === route.read) return route;
  const selection = settleQuarterSelection(route.selection, read, replaced);
  return { ...route, selection, read };
}

function settleQuarterSelection(
  selection: QuarterSelection,
  read: QuarterReadState,
  replaced: boolean,
): QuarterSelection {
  if (selection.kind !== 'pending') return replaced ? { kind: 'resolved', key: null } : selection;
  if (read.kind !== 'received') return selection;
  const { incomplete, labels } = projectQuarterSnapshot(read, null);
  if (incomplete) return selection;
  const only = labels.length === 1 ? labels[0] : undefined;
  return { kind: 'resolved', key: only?.kind === 'period' ? only.key : null };
}

export function projectQuarterSnapshot(
  state: QuarterReadState,
  selected: string | null,
  protection?: AssistantKrDisplayProjection,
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
    projectQuarterReview(
      snapshot.entries,
      selected,
      state.kind === 'received' ? protection : undefined,
    );
  const incomplete = Boolean(
    snapshot.readOnlyReason || snapshot.unreadKeys?.length || hasUnknownLinks,
  );
  const emptyReason = incomplete ? 'partial' : 'absent';
  const protectedIncomplete = protection && (protection.incomplete || state.kind !== 'received');
  const factsEmptyReason = protectedIncomplete ? 'partial' : emptyReason;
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
        result.facts.length === 0 ? { ...result, emptyReason: factsEmptyReason } : result,
      ),
    })),
    incomplete,
    hasDeletedLinks,
    ...(protectedIncomplete && { protectedIncomplete: true }),
    ...(labels.length === 0 && { emptyReason }),
  };
}
