export const MODEL_VERSION = 2;
export const MAX_RECORD_BYTES = 256 * 1024;

const uuid = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const encoder = new TextEncoder();

export type Fields = Record<string, unknown>;
export type DecodeFailure = 'invalid' | 'size' | 'unsupported-version';

export type DecodeResult<Value> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly reason: DecodeFailure };

export interface RecordVersion<Version extends number> {
  readonly v: Version;
  readonly ver: string;
  readonly at: number;
}

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && uuid.test(value);
}

export function isObject(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isModelVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function recordByteLength(value: string): number {
  return encoder.encode(value).byteLength;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, field: unknown) => {
    if (!isObject(field)) return field;
    return Object.fromEntries(
      Object.keys(field)
        .sort((first, second) => (first < second ? -1 : Number(first > second)))
        .map((key) => [key, field[key]]),
    );
  });
}

export function hasOnlyFields(record: Fields, allowed: readonly string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key));
}

export function isNonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

type VersionFields = { readonly v?: unknown; readonly ver?: unknown; readonly at?: unknown };
// Distribute the omission so it preserves the active/closed variants of a record.
type RecordFields<Value> = Value extends object ? Omit<Value, keyof VersionFields> : never;

export function splitRecord<Value extends object>({
  v,
  ver,
  at,
  ...record
}: Value & VersionFields) {
  return { v, ver, at, record: record as RecordFields<Value> };
}

export function decodeRecordEnvelope<Version extends number>(
  value: string,
  versions: readonly Version[],
): DecodeResult<{ version: RecordVersion<Version>; record: Fields }> {
  if (typeof value !== 'string') return { ok: false, reason: 'invalid' };
  if (recordByteLength(value) > MAX_RECORD_BYTES) return { ok: false, reason: 'size' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (!isObject(parsed)) return { ok: false, reason: 'invalid' };
  const { v, ver, at, record } = splitRecord(parsed);
  if (!isModelVersion(v)) return { ok: false, reason: 'invalid' };
  const supported = versions.find((version) => version === v);
  if (supported === undefined) return { ok: false, reason: 'unsupported-version' };
  if (
    !isUuid(ver) ||
    typeof at !== 'number' ||
    !Number.isSafeInteger(at) ||
    Number.isNaN(new Date(at).getTime())
  ) {
    return { ok: false, reason: 'invalid' };
  }

  return { ok: true, value: { version: { v: supported, ver, at }, record } };
}
