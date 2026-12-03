import { createHash } from 'node:crypto';
import type {
  JournalCaptureAddressV1,
  JournalCaptureOutcomeV1,
  JournalCaptureStateV1,
  JournalReceiptV1,
} from '@super-productivity/plugin-api';
import { vi } from 'vitest';
import type { JournalApplyCommand, JournalApplyOutcome } from '../../src/app/journal-apply';
import type { JournalFacade } from '../../src/app/journal-delivery';
import { applyPlan, classifyPlan, type Plan, type PlanState } from '../../src/core/plan';
import { decodeRecord } from '../../src/core/records';
import { inspectRecords, type ReadSnapshot } from '../../src/platform/facade';

export type JournalTestFacade = {
  read(keys?: readonly string[]): Promise<ReadSnapshot>;
  submit(command: JournalApplyCommand): {
    requestId: string;
    outcome: Promise<JournalApplyOutcome>;
  };
  readWipe(): Promise<string | undefined>;
  readReceipt: JournalFacade['readReceipt'];
  isApplying(requestId: string): boolean;
  readCaptureState(address: JournalCaptureAddressV1): Promise<JournalCaptureStateV1>;
};

export function journalWriteRecord(write: Plan['writes'][number]) {
  const value = decodeRecord(write.key, write.value);
  if (!value.ok) throw new Error(value.reason);
  return value.value;
}

export function createJournalHost(initial: PlanState) {
  let snapshot = initial;
  const transfers = new Map<
    string,
    {
      address: JournalCaptureAddressV1;
      write: Plan['writes'][number];
      capture: JournalCaptureOutcomeV1;
      receipt: JournalReceiptV1['receipt'];
    }
  >();
  const gate = vi.fn<() => Promise<void>>(() => Promise.resolve());
  function transferFor(address: JournalCaptureAddressV1) {
    const transfer = transfers.get(address.requestId);
    return transfer?.address.key === address.key && transfer.address.ver === address.ver
      ? transfer
      : undefined;
  }

  const facade = {
    read: vi.fn<JournalTestFacade['read']>(() => Promise.resolve(inspectRecords(snapshot))),
    readWipe: () => Promise.resolve('absent'),
    submit: vi.fn<JournalTestFacade['submit']>((command) => {
      const requestId = `20000000-0000-4000-8000-${String(transfers.size).padStart(12, '0')}`;
      const [write] = command.plan.writes;
      if (!write || command.plan.writes.length !== 1) throw new Error('Expected one journal write');
      const address = { requestId, key: write.key, ver: journalWriteRecord(write).ver };
      const transfer = {
        address,
        write,
        capture: { state: 'pending' } as JournalCaptureOutcomeV1,
        receipt: { state: 'pending' } as JournalReceiptV1['receipt'],
      };
      transfers.set(requestId, transfer);
      const outcome = gate().then((): JournalApplyOutcome => {
        const checked = classifyPlan(snapshot, command.plan);
        if (command.expectedWipe !== 'absent' || !checked.ok) {
          transfer.capture = { state: 'rejected', code: 'capture-rejected' };
          return { kind: 'rejected', code: 'capture-rejected', requestId };
        }
        snapshot = applyPlan(snapshot, command.plan);
        const transferred = checked.writes.length === 0 ? 0 : 1;
        transfer.capture = { state: 'committed', transferred };
        return { kind: 'handoff', requestId, handoff: { transferred, total: 1, writes: [write] } };
      });
      return { requestId, outcome };
    }),
    readReceipt: vi.fn<JournalTestFacade['readReceipt']>((address) =>
      Promise.resolve({
        reply: {
          address,
          sync: 'ok',
          receipt: transferFor(address)?.receipt ?? { state: 'unknown' },
        },
        isBindingCurrent: () => true,
      }),
    ),
    isApplying: (requestId) => transfers.get(requestId)?.capture.state === 'pending',
    readCaptureState: (address) => {
      const value = snapshot.entries[address.key];
      const capture = transferFor(address)?.capture ?? { state: 'unknown' as const };
      if (value === undefined)
        return Promise.resolve({ address, capture, current: { state: 'absent' } });
      const decoded = decodeRecord(address.key, value);
      const current = decoded.ok
        ? { state: 'value' as const, value, ver: decoded.value.ver }
        : { state: 'unread' as const };
      return Promise.resolve({ address, capture, current });
    },
  } satisfies JournalTestFacade;

  function acknowledge(index: number, savedAt: number): JournalCaptureAddressV1 {
    const transfer = [...transfers.values()][index];
    if (transfer?.capture.state !== 'committed') throw new Error('Expected a committed transfer');
    transfer.receipt = {
      state: 'saved',
      savedAt,
      valueSha256: createHash('sha256').update(transfer.write.value, 'utf8').digest('hex'),
    };
    return transfer.address;
  }

  return { facade, gate, acknowledge };
}
