import { readKrProjection, type KrProjectionPorts } from '../core/assistant-kr-projection';

// Inject via the verified preload. Responses from the ordinary plugin bridge and
// from imported plugin data do not implement this port.
export type ProtectedKrReadPort = Pick<KrProjectionPorts, 'readRegistry' | 'observe'>;

export async function krSha256(bytes: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(bytes));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function decodeBase64(value: string) {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

async function verifyEd25519(spki: string, message: string, signature: string) {
  try {
    const key = await crypto.subtle.importKey('spki', decodeBase64(spki), 'Ed25519', false, [
      'verify',
    ]);
    return await crypto.subtle.verify(
      'Ed25519',
      key,
      decodeBase64(signature),
      new TextEncoder().encode(message),
    );
  } catch {
    return false;
  }
}

export function readProtectedKr(host: ProtectedKrReadPort, lineId?: string) {
  return readKrProjection({
    async readRegistry() {
      const registry = await host.readRegistry();
      return lineId === undefined || registry?.line.lineId === lineId ? registry : undefined;
    },
    observe: () => host.observe(),
    sha256: krSha256,
    now: Date.now,
    verifyEd25519,
  });
}
