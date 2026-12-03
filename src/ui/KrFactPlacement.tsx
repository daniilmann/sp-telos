import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  readKrBlockLayout,
  type KrBlockLayout,
  type KrBlockList,
  type WatchKrBlocks,
} from '../app/kr-blocks';
import type { KrFact } from '../core/kr-measurements';

type ManualFact = Pick<KrFact, 'key' | 'at' | 'value'>;
type FactList = Omit<KrBlockList, 'manual'> & {
  readonly facts: readonly ManualFact[];
  readonly emptyReason?: 'partial' | 'absent' | undefined;
};

type Placement = FactList & {
  readonly snapshot: object | undefined;
};

interface Subscription {
  snapshot: object;
  manualCount: number;
  handle?: ReturnType<WatchKrBlocks>;
}

const checkingLayout: KrBlockLayout = { state: 'checking', rows: [] };
const incompleteLayout: KrBlockLayout = { state: 'incomplete', rows: [] };

function closeSubscription(current: Subscription | undefined) {
  try {
    current?.handle?.close();
  } catch {
    // The host may already have torn down placement.
  }
}

function useKrBlockLayout({
  krKey,
  kind,
  facts,
  snapshot,
  watch,
}: Placement & { readonly watch: WatchKrBlocks }) {
  const [received, setReceived] = useState<{ snapshot: object; layout: KrBlockLayout }>();
  const subscriptionRef = useRef<Subscription | undefined>(undefined);
  const enabled = snapshot !== undefined;

  useLayoutEffect(
    () => () => {
      const current = subscriptionRef.current;
      subscriptionRef.current = undefined;
      closeSubscription(current);
    },
    [krKey, kind, watch, enabled],
  );

  useLayoutEffect(() => {
    if (!snapshot) return;
    const current = subscriptionRef.current;
    if (current?.snapshot === snapshot) return;
    const manual = facts.map(({ key, at }) => ({ key, at }));
    try {
      if (current?.handle) {
        current.snapshot = snapshot;
        current.manualCount = manual.length;
        current.handle.update(manual);
      } else {
        const opening: Subscription = { snapshot, manualCount: manual.length };
        subscriptionRef.current = opening;
        opening.handle = watch({ krKey, kind, manual }, (layout) => {
          if (subscriptionRef.current === opening)
            setReceived({
              snapshot: opening.snapshot,
              layout: readKrBlockLayout(layout, kind, opening.manualCount),
            });
        });
      }
    } catch {
      subscriptionRef.current = { snapshot, manualCount: manual.length };
      closeSubscription(current);
      setReceived({ snapshot, layout: incompleteLayout });
    }
  }, [watch, snapshot, facts, krKey, kind]);

  return received && received.snapshot === snapshot ? received.layout : checkingLayout;
}

const enteredAt = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'short',
  timeStyle: 'short',
  hourCycle: 'h23',
});

function manualRow(fact: ManualFact, kind: KrBlockList['kind']) {
  if (kind === 'card')
    return (
      <li class="list-item" key={fact.key}>
        {fact.value}
      </li>
    );
  return (
    <li key={fact.key}>
      <div class="quarter-text">{fact.value}</div>
      <time class="text-muted" dateTime={new Date(fact.at).toISOString()}>
        Внесено · {enteredAt.format(fact.at)}
      </time>
    </li>
  );
}

function factRows(
  facts: readonly ManualFact[],
  kind: KrBlockList['kind'],
  blocks: KrBlockLayout['rows'],
) {
  const rows = [];
  let next = 0;
  for (const { id, before, height } of blocks) {
    for (const fact of facts.slice(next, before)) rows.push(manualRow(fact, kind));
    rows.push(
      <li
        key={`protected:${id}`}
        data-planner-kr-block={id}
        aria-hidden="true"
        style={{ height: `${String(height)}px`, flexShrink: 0, listStyle: 'none' }}
      />,
    );
    next = before;
  }
  for (const fact of facts.slice(next)) rows.push(manualRow(fact, kind));
  return rows;
}

function FactRows({
  facts,
  kind,
  emptyReason,
  layout,
}: FactList & { readonly layout?: KrBlockLayout | undefined }) {
  const rows = factRows(facts, kind, layout?.rows ?? []);
  const { journal, state } = layout ?? {};
  return (
    <>
      {rows.length > 0 && <ul class="list">{rows}</ul>}
      {journal && (
        <div
          data-planner-kr-block={journal.id}
          aria-hidden="true"
          style={{ height: `${String(journal.height)}px`, flexShrink: 0 }}
        />
      )}
      {state === 'incomplete' && <p role="status">Защищённые измерения прочитаны не полностью.</p>}
      {rows.length === 0 && emptyReason === 'partial' && <p>Данных о фактах недостаточно.</p>}
      {rows.length === 0 &&
        emptyReason === 'absent' &&
        (state === undefined || state === 'ready') && <p>В текущих данных нет внесённых фактов.</p>}
    </>
  );
}

function WatchedFacts(placement: Placement & { readonly watch: WatchKrBlocks }) {
  const layout = useKrBlockLayout(placement);
  return <FactRows {...placement} layout={layout} />;
}

export function KrFactPlacement({
  watch,
  ...placement
}: Placement & { readonly watch: WatchKrBlocks | undefined }) {
  return watch ? <WatchedFacts {...placement} watch={watch} /> : <FactRows {...placement} />;
}
