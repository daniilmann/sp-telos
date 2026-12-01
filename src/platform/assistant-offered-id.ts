import { canonicalJson } from '../core/record-codec';

export async function assistantOfferedId(
  lineId: string,
  turnId: string,
  krRef: string,
  { start, end }: { readonly start: number; readonly end: number },
): Promise<string> {
  const identity = canonicalJson(['telos-assistant-offered', lineId, turnId, krRef, start, end]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
  const uuid = new DataView(digest, 0, 16);
  // UUIDv8 with the RFC variant, carrying the truncated application-specific digest.
  uuid.setUint8(6, (uuid.getUint8(6) & 0x0f) | 0x80);
  uuid.setUint8(8, (uuid.getUint8(8) & 0x3f) | 0x80);
  const hex = Array.from(new Uint8Array(digest, 0, 16), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
