import { isDigest, type Sha256 } from './assistant-kr-format';
import { readCanonical } from './assistant-kr-journal';
import {
  isProtectedKrKey,
  readProtectedFact,
  readProtectedOutcome,
  FACT_PREFIX,
  OUTCOME_PREFIX,
} from './assistant-kr-outcome';
import { isUuid } from './record-codec';
import { decodeRecord, WIPE_KEY } from './records';

export interface KrStockValue {
  readonly key: string;
  // Decoded Telos record and digest of its exact host persistence wrapper.
  readonly bytes: string;
  readonly wrapperDigest: string;
}

export interface KrStockRecord {
  readonly key: string;
  readonly ver: string;
  readonly valueDigest: string;
  readonly wrapperDigest: string;
  readonly kind: 'value' | 'tombstone' | 'wipe';
}

export function isStockKey(key: string): boolean {
  return key === WIPE_KEY || isProtectedKrKey(key);
}

export async function describeKrStock(
  { key, bytes, wrapperDigest }: KrStockValue,
  sha256: Sha256,
): Promise<KrStockRecord | undefined> {
  if (!isStockKey(key) || !isDigest(wrapperDigest)) return undefined;
  const marker = decodeRecord(WIPE_KEY, bytes);
  if (marker.ok && key === WIPE_KEY)
    return {
      key,
      ver: marker.value.ver,
      kind: 'wipe',
      valueDigest: await sha256(bytes),
      wrapperDigest,
    };
  if (key === WIPE_KEY) return undefined;
  const tombstone = decodeRecord('kr:' + key.slice(key.indexOf(':') + 1), bytes);
  if (tombstone.ok && 'deleted' in tombstone.value && tombstone.value.v === 2) {
    return {
      key,
      ver: tombstone.value.ver,
      kind: 'tombstone',
      valueDigest: await sha256(bytes),
      wrapperDigest,
    };
  }
  let value;
  if (key.startsWith(FACT_PREFIX)) value = readProtectedFact(key, bytes);
  else if (key.startsWith(OUTCOME_PREFIX)) value = readProtectedOutcome(key, bytes);
  else value = readCanonical(key, bytes);
  return (
    value && { key, ver: value.ver, kind: 'value', valueDigest: await sha256(bytes), wrapperDigest }
  );
}

export function isKrStockRecord({ key, ver, valueDigest, wrapperDigest, kind }: KrStockRecord) {
  return (
    isStockKey(key) &&
    isUuid(ver) &&
    isDigest(valueDigest) &&
    isDigest(wrapperDigest) &&
    (key === WIPE_KEY ? kind === 'wipe' : kind === 'value' || kind === 'tombstone')
  );
}
