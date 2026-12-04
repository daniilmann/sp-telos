import { canonicalJson, isUuid } from '../core/records';
import type { Draft } from '../platform/draft-store';

export interface DraftWipeRow {
  readonly key: string;
  readonly draft: Draft;
}

export interface DraftWipeSnapshot {
  readonly handledVer: string | undefined;
  readonly rows: readonly DraftWipeRow[];
}

export type DraftWipeResult = 'processed' | 'stale';
export type DraftWipeChoice = 'keep' | 'delete';
type Operation = 'read' | 'remove' | 'mark';

export type DraftWipeView =
  | { readonly phase: 'idle' | 'loading' | 'applying' }
  | { readonly phase: 'question'; readonly ver: string; readonly count: number }
  | { readonly phase: 'error'; readonly operation: Operation };

interface Ports {
  readSnapshot(): Promise<DraftWipeSnapshot>;
  removeIfCurrent(
    key: string,
    expectedHandledVer: string | undefined,
    matches: (current: Draft) => boolean,
  ): Promise<DraftWipeResult>;
  markHandled(ver: string, expectedHandledVer: string | undefined): Promise<DraftWipeResult>;
}

export function matchesWipeDraft(current: Draft, shown: Draft): boolean {
  if (isUuid(shown.intentId)) return current.intentId === shown.intentId;
  return (
    !('intentId' in shown) &&
    !('intentId' in current) &&
    canonicalJson(current) === canonicalJson(shown)
  );
}

export function createDraftWipe(ports: Ports, onChange?: () => void) {
  let view: DraftWipeView = { phase: 'idle' };
  let observed: string | undefined;
  let revision = 0;
  let snapshot: DraftWipeSnapshot | undefined;
  let active: Promise<void> | undefined;

  function show(next: DraftWipeView) {
    view = next;
    onChange?.();
  }

  async function read(ver: string, failure?: Operation) {
    const turn = revision;
    try {
      const current = await ports.readSnapshot();
      if (revision !== turn) return;
      snapshot = current;
      if (failure) show({ phase: 'error', operation: failure });
      else if (current.handledVer === ver || !current.rows.length) show({ phase: 'idle' });
      else show({ phase: 'question', ver, count: current.rows.length });
    } catch {
      if (revision === turn) show({ phase: 'error', operation: failure ?? 'read' });
    }
  }

  function start(work: () => Promise<void>): Promise<void> {
    const turn = revision;
    const running = Promise.resolve()
      .then(work)
      .finally(() => {
        active = undefined;
        if (revision !== turn) return load();
        return undefined;
      });
    active = running;
    return running;
  }

  function load() {
    snapshot = undefined;
    const ver = observed;
    if (!ver) {
      show({ phase: 'idle' });
      return Promise.resolve();
    }
    const running = start(() => read(ver));
    show({ phase: 'loading' });
    return running;
  }

  async function apply(
    ver: string,
    shown: DraftWipeSnapshot,
    choice: DraftWipeChoice,
    turn: number,
  ) {
    const currentTurn = () => revision === turn;
    let operation: Operation = 'remove';
    const { handledVer, rows } = shown;
    try {
      if (choice === 'delete') {
        for (const { key, draft } of rows) {
          if (!currentTurn()) return;
          const result = await ports.removeIfCurrent(
            key,
            handledVer,
            (current) => currentTurn() && matchesWipeDraft(current, draft),
          );
          if (!currentTurn()) return;
          if (result === 'stale') {
            await read(ver);
            return;
          }
        }
      }
      if (!currentTurn()) return;
      operation = 'mark';
      const result = await ports.markHandled(ver, handledVer);
      if (!currentTurn()) return;
      if (result === 'stale') {
        await read(ver);
        return;
      }
      snapshot = { handledVer: ver, rows: [] };
      show({ phase: 'idle' });
    } catch {
      if (currentTurn()) await read(ver, operation);
    }
  }

  return {
    observe(ver: string) {
      const next = isUuid(ver) ? ver : undefined;
      if (next === observed) {
        if (!active && next && view.phase === 'idle' && snapshot && snapshot.handledVer !== next)
          return load();
        return active ?? Promise.resolve();
      }
      observed = next;
      ++revision;
      if (active) {
        show({ phase: 'loading' });
        return active;
      }
      return load();
    },
    view: () => view,
    keys: () => snapshot?.rows.map(({ key }) => key) ?? [],
    handled: (ver: string) => snapshot?.handledVer === ver,
    applying: (ver: string) => view.phase === 'applying' && observed === ver,
    async answer(choice: DraftWipeChoice, question = view) {
      if (view !== question || view.phase !== 'question' || !snapshot || active) return;
      const { ver } = view;
      const shown = snapshot;
      const turn = revision;
      const running = start(() => apply(ver, shown, choice, turn));
      show({ phase: 'applying' });
      await running;
    },
    retry() {
      if (active || view.phase !== 'error') return active ?? Promise.resolve();
      return load();
    },
  };
}

export type DraftWipe = ReturnType<typeof createDraftWipe>;
