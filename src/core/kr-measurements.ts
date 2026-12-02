import type { AssistantKrDisplayMeasurement } from './assistant-kr-display';
import { decodeRecord, type StoredRecord } from './records';

export type KrFact = Extract<StoredRecord, { kind: 'kr-value' }> & { readonly key: string };

export function readFact(key: string, raw: string): KrFact | undefined {
  const decoded = decodeRecord(key, raw);
  return decoded.ok && 'kind' in decoded.value && decoded.value.kind === 'kr-value'
    ? { ...decoded.value, key }
    : undefined;
}

export type DisplayMeasurement = KrFact | AssistantKrDisplayMeasurement;

export function compareKrFacts(a: DisplayMeasurement, b: DisplayMeasurement): number {
  return a.at - b.at || a.key.localeCompare(b.key);
}
