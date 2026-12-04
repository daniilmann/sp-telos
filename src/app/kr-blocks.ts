import { isObject } from '../core/records';

type ManualOrder = readonly { key: string; at: number }[];

export interface KrBlockList {
  krKey: string;
  kind: 'card' | 'quarter';
  manual: ManualOrder;
}

interface KrBlock {
  id: string;
  height: number;
}

type KrRowBlock = KrBlock & { before: number };

export interface KrBlockLayout {
  state: 'checking' | 'incomplete' | 'ready';
  rows: readonly KrRowBlock[];
  journal?: KrBlock;
}

// Keep this structural until the desktop API is available in the released SDK.
export type WatchKrBlocks = (
  list: KrBlockList,
  receive: (layout: KrBlockLayout) => void,
) => {
  update: (manual: ManualOrder) => void;
  close: () => void;
};

const incomplete: KrBlockLayout = { state: 'incomplete', rows: [] };

function isBlock(value: unknown): value is KrBlock {
  return (
    isObject(value) &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.height === 'number' &&
    Number.isFinite(value.height) &&
    value.height > 0
  );
}

export function readKrBlockLayout(
  value: unknown,
  kind: KrBlockList['kind'],
  manualCount: number,
): KrBlockLayout {
  if (!isObject(value)) return incomplete;
  if (value.state === 'checking') return { state: 'checking', rows: [] };
  if (value.state !== 'ready' || !Array.isArray(value.rows)) return incomplete;

  const rows: KrRowBlock[] = [];
  const ids = new Set<string>();
  for (const row of value.rows as unknown[]) {
    if (!isObject(row)) return incomplete;
    const { before } = row;
    if (
      !isBlock(row) ||
      typeof before !== 'number' ||
      !Number.isInteger(before) ||
      before < 0 ||
      before > manualCount ||
      before < (rows[rows.length - 1]?.before ?? 0) ||
      ids.has(row.id)
    )
      return incomplete;
    ids.add(row.id);
    rows.push({ id: row.id, height: row.height, before });
  }

  const { journal } = value;
  if (journal === undefined) return { state: 'ready', rows };
  if (kind !== 'card' || !isBlock(journal) || ids.has(journal.id)) return incomplete;
  return { state: 'ready', rows, journal: { id: journal.id, height: journal.height } };
}
