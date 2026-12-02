import { ATTESTATION_DOMAIN, type ProtectedKrOutcome } from './assistant-kr-outcome';
import {
  assistantJcs,
  sameKrLine,
  sameSigningScope,
  type KrLine,
  type KrSigningScope,
  type Sha256,
} from './assistant-kr-format';
import type { KrServerReadback, KrSnapshotAnchor, KrStockValue } from './assistant-kr-stock';

export interface KrSignerBinding {
  readonly scope: KrSigningScope;
  readonly signerId: string;
  readonly publicKeySpki: string;
  readonly trust:
    | { readonly state: 'active'; readonly from: number; readonly until: number }
    | { readonly state: 'closed'; readonly outcomeDigests: readonly string[] };
}

export interface KrProjectionRegistry {
  readonly revision: string;
  readonly line: KrLine;
  readonly until: number;
  readonly signers: readonly KrSignerBinding[];
  readonly initial?: KrSnapshotAnchor;
}

export interface OwnedPair {
  readonly scope: KrSigningScope;
  readonly clientId: string;
  readonly attemptId: string;
  readonly factOpId: string;
  readonly outcomeOpId: string;
  readonly factWrapperDigest: string;
  readonly outcomeWrapperDigest: string;
  readonly factDigest: string;
  readonly outcomeDigest: string;
  // Exact wipe wrapper at the durable commit, or null for a proven absent marker.
  readonly wipeWrapperDigest: string | null;
  readonly receipt?: {
    readonly opId: string;
    readonly serverSeq: number;
    readonly valueSha256: string;
    readonly wrapperSha256: string;
  };
}

export interface KrProjectionObservation {
  readonly registryRevision: string;
  readonly line: KrLine;
  // Current local protected records and exact authenticated remote history are distinct reads.
  readonly current: readonly KrStockValue[];
  readonly readback?: KrServerReadback;
  readonly own?: {
    readonly scope: KrSigningScope;
    readonly clientId: string;
    readonly pairs: readonly OwnedPair[];
  };
  // The host fences cursor, scope, keys, tombstones, wipe, own commits and applicable receipts.
  isCurrent(): boolean;
}

export interface KrProjectionPorts {
  readonly sha256: Sha256;
  verifyEd25519(spki: string, message: string, signature: string): Promise<boolean>;
  readRegistry(): Promise<KrProjectionRegistry | undefined>;
  observe(): Promise<KrProjectionObservation | undefined>;
  now(): number;
}

export async function verifyKrAttestation(
  links: { readonly offeredDigest: string; readonly decisionDigest?: string },
  outcome: ProtectedKrOutcome,
  factDigest: string,
  outcomeDigest: string,
  registry: KrProjectionRegistry,
  ports: KrProjectionPorts,
): Promise<number | undefined> {
  const {
    attestation: { payload, signature },
    ...body
  } = outcome;
  if (
    !sameKrLine(payload.scope, registry.line) ||
    links.offeredDigest !== payload.offeredDigest ||
    links.decisionDigest !== payload.decisionDigest ||
    factDigest !== payload.factValueDigest ||
    (await ports.sha256(assistantJcs(body))) !== payload.outcomeBodyDigest
  )
    return undefined;
  const bindings = registry.signers.filter(
    ({ scope, signerId }) =>
      signerId === payload.signerId && sameSigningScope(scope, payload.scope),
  );
  const binding = bindings.length === 1 ? bindings[0] : undefined;
  if (!binding) return undefined;
  const trust = binding.trust;
  const admitted =
    trust.state === 'active'
      ? trust.from <= Date.parse(payload.consentAtUtc) &&
        outcome.at < trust.until &&
        outcome.at <= ports.now() &&
        ports.now() < trust.until
      : trust.outcomeDigests.includes(outcomeDigest);
  if (
    !admitted ||
    !(await ports.verifyEd25519(
      binding.publicKeySpki,
      ATTESTATION_DOMAIN + assistantJcs(payload),
      signature,
    ))
  )
    return undefined;
  return trust.state === 'active' ? trust.until : Number.POSITIVE_INFINITY;
}
