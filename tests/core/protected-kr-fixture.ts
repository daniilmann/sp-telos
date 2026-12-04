import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import type { KrSigningScope } from '../../src/core/assistant-kr-format';
import type {
  KrProjectionObservation,
  KrProjectionRegistry,
} from '../../src/core/assistant-kr-projection';
import {
  anchorKrCleanGenesis,
  type KrServerOperation,
  type KrStockValue,
} from '../../src/core/assistant-kr-stock';

export const uuid = (id: number) => `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`;
export const now = 1_800_000_000_000;
export const scope: KrSigningScope = {
  lineId: 'fixture-line',
  httpsOrigin: 'https://fixture.invalid',
  accountId: '42',
  profileId: 'fixture-A',
  generation: 1,
};
export const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
export const sha256 = (bytes: string) => Promise.resolve(digest(bytes));

// Independent serialization of the fixed field names emitted by fork kr-pair.ts.
const bytes = (value: object): string =>
  JSON.stringify(value, (_field, item: unknown) =>
    item !== null && typeof item === 'object'
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : Number(a > b))))
      : item,
  );

export const put = (key: string, value: object): KrStockValue => {
  const serialized = bytes(value);
  return { key, bytes: serialized, wrapperDigest: digest('fixture-wrapper:' + serialized) };
};

const row = (n: number) => ({ v: 2, ver: uuid(n), at: now - 1000 });
export const position = (n: number) => ({
  serverSeq: n,
  opId: uuid(30 + n),
  wireDigest: digest(`fixture-wire-${String(n)}`),
});
export const delta = (n: number, ...values: KrStockValue[]): KrServerOperation => ({
  ...position(n),
  kind: 'delta',
  clientId: 'fixture-client',
  changes: values.map((value) => ({ kind: 'put', value })),
});
export const importOperation: KrServerOperation = {
  ...position(1),
  kind: 'initial-import',
  encrypted: true,
  values: [],
};
export const krKey = 'kr:' + uuid(2);
export const proposalId = uuid(3);
export const attemptId = uuid(4);
export const factKey = 'assistant-kr-value:' + attemptId;
export const outcomeKey = 'assistant-outcome:' + attemptId;
export const offered = put('assistant-offered:' + proposalId, {
  ...row(5),
  kind: 'offered',
  proposalId,
  lineId: scope.lineId,
  value: 12,
  krRef: krKey,
  turnId: uuid(6),
  quoteRef: { start: 5, end: 7 },
  agent: { providerId: 'fixture', model: 'fixture' },
});
export const decision = put('assistant-decision:' + proposalId, {
  ...row(4),
  kind: 'decision',
  proposalId,
  lineId: scope.lineId,
  offeredVer: uuid(5),
  status: 'approved',
  approvedValue: '13',
});
export const fact = put(factKey, {
  ...row(4),
  kind: 'assistant-kr-value',
  krKey,
  value: '13',
  proposalId,
  outcomeKey,
});
const outcomeBody = {
  ...row(4),
  kind: 'assistant-outcome',
  at: now,
  status: 'applied',
  proposalId,
  attemptId,
  offeredKey: offered.key,
  decisionKey: decision.key,
  factKey,
  outcomeKey,
};
const payload = {
  format: 1,
  scope,
  signerId: 'fixture-signer',
  proposalId,
  attemptId,
  consentDigest: digest('fixture consent'),
  consentAtUtc: new Date(now - 1000).toISOString(),
  commitPreparedAtUtc: new Date(now).toISOString(),
  offeredDigest: digest(offered.bytes),
  decisionDigest: digest(decision.bytes),
  factOpId: position(4).opId,
  outcomeOpId: position(5).opId,
  factKey,
  factVer: attemptId,
  factValueDigest: digest(fact.bytes),
  outcomeKey,
  outcomeVer: attemptId,
  outcomeBodyDigest: digest(bytes(outcomeBody)),
};

// Fixed, publicly known synthetic seed. Never used outside this fixture.
const privateKey = createPrivateKey({
  key: Buffer.from('302e020100300506032b657004220420' + '6f'.repeat(32), 'hex'),
  format: 'der',
  type: 'pkcs8',
});
export const outcome = put(outcomeKey, {
  ...outcomeBody,
  attestation: {
    payload,
    signature: sign(
      null,
      Buffer.from('planner.assistant-kr.outcome.v1\0' + bytes(payload)),
      privateKey,
    ).toString('base64'),
  },
});
export const values = [offered, decision, fact, outcome];
export const operations = [importOperation, ...values.map((value, i) => delta(i + 2, value))];

export async function fixture() {
  const initial = await anchorKrCleanGenesis(scope, position(1), sha256);
  if (!initial) throw new Error('Invalid synthetic fixture');
  const registry: KrProjectionRegistry = {
    revision: 'synthetic-revision',
    line: scope,
    initial,
    until: now + 10_000,
    signers: [
      {
        signerId: 'fixture-signer',
        scope,
        publicKeySpki: createPublicKey(privateKey)
          .export({ type: 'spki', format: 'der' })
          .toString('base64'),
        trust: { state: 'active', from: now - 1000, until: now + 10_000 },
      },
    ],
  };
  const observation: KrProjectionObservation = {
    registryRevision: registry.revision,
    line: scope,
    current: [...values].reverse(),
    readback: { line: scope, head: 5, operations },
    isCurrent: () => true,
  };
  return { initial, observation, registry };
}

export const pair = {
  scope,
  wipeWrapperDigest: null,
  attemptId,
  clientId: 'fixture-client',
  factOpId: position(4).opId,
  outcomeOpId: position(5).opId,
  factDigest: digest(fact.bytes),
  outcomeDigest: digest(outcome.bytes),
  factWrapperDigest: fact.wrapperDigest,
  outcomeWrapperDigest: outcome.wrapperDigest,
  receipt: {
    opId: position(4).opId,
    serverSeq: 5,
    valueSha256: digest(fact.bytes),
    wrapperSha256: fact.wrapperDigest,
  },
};
