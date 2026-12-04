import { isObject } from './record-codec';

const utf8 = new TextEncoder();
const unicode = new TextDecoder('utf-8', { ignoreBOM: true });

// RFC 8785. Assemble object members directly so integer-like keys stay sorted by UTF-16.
export function assistantJcs(value: unknown): string {
  if (typeof value === 'string') {
    if (unicode.decode(utf8.encode(value)) !== value) throw new Error('Invalid Unicode');
    return JSON.stringify(value);
  }
  if (value === null || typeof value === 'boolean' || Number.isFinite(value)) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(assistantJcs).join(',') + ']';
  if (!isObject(value)) throw new Error('Invalid canonical value');
  return (
    '{' +
    Object.keys(value)
      .sort(compareCodeUnits)
      .map((key) => assistantJcs(key) + ':' + assistantJcs(value[key]))
      .join(',') +
    '}'
  );
}

export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : Number(a > b);
}

export type Sha256 = (bytes: string) => Promise<string>;

export function isDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

export interface KrLine {
  readonly lineId: string;
  readonly httpsOrigin: string;
  readonly accountId: string;
}

export interface KrSigningScope extends KrLine {
  readonly profileId: string;
  readonly generation: number;
}

export function sameKrLine(a: KrLine, b: KrLine): boolean {
  return a.lineId === b.lineId && a.accountId === b.accountId && a.httpsOrigin === b.httpsOrigin;
}

export function sameSigningScope(a: KrSigningScope, b: KrSigningScope): boolean {
  return sameKrLine(a, b) && a.profileId === b.profileId && a.generation === b.generation;
}

export function isKrLine(line: KrLine): boolean {
  try {
    const url = new URL(line.httpsOrigin);
    return (
      !!line.lineId.trim() &&
      !!line.accountId.trim() &&
      url.protocol === 'https:' &&
      url.origin === line.httpsOrigin
    );
  } catch {
    return false;
  }
}

export function isUtcInstant(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}
