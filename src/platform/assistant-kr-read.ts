import { createProtectedKrRefresh, type KrProjectionReader } from '../app/protected-kr-refresh';
import {
  incompleteKrProjection,
  readKrProjection,
  type KrProjectionObservation,
  type KrProjectionPorts,
} from '../core/assistant-kr-projection';

// Inject via the verified preload. Responses from the ordinary plugin bridge and
// from imported plugin data do not implement this port.
type KrReadSource = Pick<KrProjectionPorts, 'readRegistry' | 'observe'>;

export interface ProtectedKrReadPort extends KrReadSource {
  // Unique for every observed change, including loss and recovery of a previously seen state.
  revision(): string | null;
  // Update revision and invalidate synchronously in the receiving context.
  onRevisionChange(invalidate: () => void): () => void;
}

export interface VerifiedKrEvidencePort extends Pick<
  ProtectedKrReadPort,
  'revision' | 'onRevisionChange' | 'readRegistry'
> {
  observe(): Promise<
    | (Pick<KrProjectionObservation, 'registryRevision' | 'line' | 'current'> &
        Required<Pick<KrProjectionObservation, 'readback'>> & { readonly observationId: string })
    | undefined
  >;
  checkObservation(observationId: string): Promise<boolean>;
}

export interface ProtectedKrRead {
  readonly revision: string | null;
  readonly read: KrProjectionReader;
}

export const incompleteProtectedKr = { revision: null, read: () => incompleteKrProjection };

function subscribeProtectedKr(
  host: ProtectedKrReadPort | undefined,
  invalidate: () => void,
): (() => void) | undefined {
  try {
    const unsubscribe = host?.onRevisionChange(invalidate);
    return typeof unsubscribe === 'function' ? unsubscribe : undefined;
  } catch {
    return undefined;
  }
}

export function connectKrProtection(
  host: ProtectedKrReadPort | undefined,
  hasAssistant: boolean,
  publish: (read: KrProjectionReader | undefined) => void,
  publishImmediately: (invalidate: () => void) => void,
) {
  let connected = false;
  const controller = createProtectedKrRefresh(
    host &&
      (async () =>
        connected ? (await readLiveProtectedKr(host)).read : incompleteProtectedKr.read),
    hasAssistant,
    publish,
  );
  const unsubscribe = subscribeProtectedKr(host, () => {
    if (connected) {
      publishImmediately(() => {
        controller.refresh(true);
      });
    }
  });
  connected = unsubscribe !== undefined;
  return {
    ...controller,
    close() {
      connected = false;
      controller.close();
      unsubscribe?.();
    },
  };
}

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

export function readProtectedKr(host: KrReadSource, lineId?: string) {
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

export async function readLiveProtectedKr(
  host: ProtectedKrReadPort,
  lineId?: string,
): Promise<ProtectedKrRead> {
  try {
    // Both halves of the push contract are required at production entry points.
    if (typeof host.onRevisionChange !== 'function') return incompleteProtectedKr;
    const revision = host.revision();
    if (!revision) return incompleteProtectedKr;
    const read = await readProtectedKr(host, lineId);
    return {
      revision,
      read() {
        try {
          return host.revision() === revision ? read() : incompleteKrProjection;
        } catch {
          return incompleteKrProjection;
        }
      },
    };
  } catch {
    return incompleteProtectedKr;
  }
}

export async function readVerifiedProtectedKr(
  host: VerifiedKrEvidencePort,
  lineId: string,
): Promise<ProtectedKrRead> {
  try {
    let invalidated = false;
    const unsubscribe = host.onRevisionChange(() => {
      invalidated = true;
    });
    try {
      const revision = host.revision();
      if (!revision) return incompleteProtectedKr;
      const isCurrent = () => !invalidated && host.revision() === revision;
      let observationId: string | undefined;
      const read = await readProtectedKr(
        {
          readRegistry: () => host.readRegistry(),
          async observe() {
            const observation = await host.observe();
            if (!observation?.observationId || !isCurrent()) return undefined;
            const { observationId: id, registryRevision, line, current, readback } = observation;
            observationId = id;
            return { registryRevision, line, current, readback, isCurrent };
          },
        },
        lineId,
      );
      if (
        observationId === undefined ||
        read() === incompleteKrProjection ||
        !(await host.checkObservation(observationId)) ||
        !isCurrent()
      )
        return incompleteProtectedKr;
      return { revision, read };
    } finally {
      unsubscribe();
    }
  } catch {
    return incompleteProtectedKr;
  }
}
