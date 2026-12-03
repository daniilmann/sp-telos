import type {
  JournalCaptureAddressV1,
  JournalCaptureStateV1,
  JournalReceiptV1,
} from '@super-productivity/plugin-api';
import type { ReadSnapshot } from '../platform/facade';
import type { JournalApplyCommand, JournalApplyOutcome, JournalRejectCode } from './journal-apply';
import { journalLive, type JournalDraft, type journalPlan } from './journal-model';
import { createSaveStatus, type SaveStatus } from './save-status';

interface BoundJournalReceipt {
  readonly reply: JournalReceiptV1;
  readonly isBindingCurrent: () => boolean;
}

export interface JournalFacade {
  read(keys?: readonly string[]): Promise<ReadSnapshot>;
  readWipe(): Promise<string | undefined>;
  submit(command: JournalApplyCommand): {
    readonly requestId: string;
    readonly outcome: Promise<JournalApplyOutcome>;
  };
  isApplying(requestId: string): boolean | Promise<boolean>;
  readCaptureState(address: JournalCaptureAddressV1): Promise<JournalCaptureStateV1>;
  readReceipt(address: JournalCaptureAddressV1): Promise<BoundJournalReceipt>;
}

export type JournalPlan = ReturnType<typeof journalPlan>;

export interface JournalEffect {
  readonly write: JournalPlan['write'];
  readonly wipe: string;
}

export function matchesJournalEffect(
  effect: JournalEffect | undefined,
  { state, wipe }: { readonly state: ReadSnapshot; readonly wipe: string | undefined },
  draft: JournalDraft | undefined,
) {
  if (!effect || !draft || effect.wipe !== wipe) return false;
  const { key, value } = effect.write;
  if (state.entries[key] !== value) return false;
  const live = journalLive(state, key);
  return live?.text === draft.fields.text && live.link === draft.fields.link;
}

export function matchesAddress(first: JournalCaptureAddressV1, second: JournalCaptureAddressV1) {
  return (
    first.key === second.key && first.ver === second.ver && first.requestId === second.requestId
  );
}

export function watchJournalReceipt(
  facade: JournalFacade,
  address: JournalCaptureAddressV1,
  plan: JournalPlan,
  now: () => number,
  onStatus: (status: SaveStatus) => void,
) {
  const status = createSaveStatus({
    now,
    onStatus,
    async read(keys) {
      const state = await facade.read(keys);
      if (
        state.unreadKeys?.includes(address.key) ||
        (state.journalIncomplete && state.entries[address.key] === undefined)
      )
        throw new Error('Unread journal receipt target');
      return state;
    },
    async readSaveState() {
      const { reply, isBindingCurrent } = await facade.readReceipt(address);
      if (!matchesAddress(reply.address, address)) throw new Error('Unmatched journal receipt');
      return {
        sync: reply.sync,
        keys: { [address.key]: reply.receipt },
        canConfirm: isBindingCurrent,
      };
    },
  });
  void status.track({ formId: address.key, generation: 0, planId: address.requestId }, plan.plan);
  return () => {
    status.close(address.key);
  };
}

interface TransferEvents {
  accepted(transfer: JournalTransfer): void;
  rejected(transfer: JournalTransfer, code: JournalRejectCode): void;
  unsettled(transfer: JournalTransfer, pending: boolean, applying: boolean): void;
}

export interface JournalTransfer {
  readonly address: JournalCaptureAddressV1;
  readonly completion: Promise<void>;
  isUnsettled(): boolean;
  check(): Promise<void> | undefined;
  close(): void;
}

export function startJournalTransfer(
  facade: JournalFacade,
  now: () => number,
  ver: string,
  command: JournalApplyCommand,
  write: JournalPlan['write'],
  events: TransferEvents,
): JournalTransfer {
  const submittedAt = now();
  const { requestId, outcome } = facade.submit(command);
  const address = { requestId, key: write.key, ver };
  let unresolved = false;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let checking: Promise<void> | undefined;

  function close() {
    closed = true;
    unresolved = false;
    clearTimeout(timer);
  }

  function check() {
    if (!unresolved || closed) return;
    if (checking) return checking;
    clearTimeout(timer);
    checking = observe().finally(() => {
      checking = undefined;
      if (!closed)
        timer = setTimeout(() => {
          void check();
        }, 1000);
    });
    return checking;
  }

  async function observe() {
    const [capture, applying, snapshot] = await Promise.all([
      facade.readCaptureState(address).catch(() => undefined),
      now() - submittedAt >= 60_000
        ? Promise.resolve()
            .then(() => facade.isApplying(requestId))
            .catch(() => undefined)
        : undefined,
      facade.read([address.key]).catch(() => undefined),
    ]);
    if (closed) return;
    const reply = capture && matchesAddress(capture.address, address) ? capture : undefined;
    if (reply?.capture.state === 'rejected') {
      close();
      events.rejected(transfer, reply.capture.code);
    } else if (
      reply?.capture.state === 'committed' &&
      reply.current.state === 'value' &&
      reply.current.ver === ver &&
      reply.current.value === write.value &&
      snapshot?.entries[address.key] === write.value &&
      !snapshot.unreadKeys?.includes(address.key)
    ) {
      close();
      events.accepted(transfer);
    } else {
      events.unsettled(
        transfer,
        applying === true || reply?.capture.state === 'pending',
        applying === true,
      );
    }
  }

  const completion = outcome
    .catch(() => ({ kind: 'unknown' as const, requestId }))
    .then((result) => {
      if (closed) return;
      if (result.requestId === requestId && result.kind === 'handoff') {
        close();
        events.accepted(transfer);
      } else if (result.requestId === requestId && result.kind === 'rejected') {
        close();
        events.rejected(transfer, result.code);
      } else {
        unresolved = true;
        events.unsettled(transfer, false, false);
        void check();
      }
    });
  const transfer: JournalTransfer = {
    address,
    completion,
    check,
    close,
    isUnsettled: () => unresolved,
  };
  return transfer;
}
