import type { JournalCaptureAddressV1 } from '@super-productivity/plugin-api';
import { formatSaveTime } from '../../src/app/save-status';
import { isPlan } from '../../src/core/plan';
import { isUuid } from '../../src/core/records';
import * as host from './save-confirmation.fixtures';
import { expect, exportAndImport, type StandProfile } from './stand';

const { form, load, saved } = host;
export type Write = { key: string; value: string; requestId: string };
type Version = { at: number; ver: string; createdAt?: number };

async function observeApply(p: StandProfile) {
  return p.frame.owner().evaluateHandle((iframe) => {
    const source = (iframe as HTMLIFrameElement).contentWindow;
    type Apply = { cmd?: string; requestId?: string; plan?: unknown };
    const applies: {
      messageId: string | undefined;
      requestId: string | undefined;
      plan: unknown;
    }[] = [];
    const listen = (
      event: MessageEvent<{ type?: string; messageId?: string; message?: Apply } | null>,
    ) => {
      if (event.origin !== window.location.origin || event.source !== source) return;
      const { type, messageId, message } = event.data ?? {};
      if (type !== 'PLUGIN_MESSAGE' || message?.cmd !== 'apply') return;
      applies.push({ messageId, requestId: message.requestId, plan: message.plan });
    };
    window.addEventListener('message', listen);
    return {
      applies,
      stop() {
        window.removeEventListener('message', listen);
      },
    };
  });
}

export async function writeFrom(p: StandProfile, action: () => Promise<unknown>, base = 'absent') {
  const observed = await observeApply(p);
  try {
    await action();
    await expect.poll(() => observed.evaluate(({ applies }) => applies.length)).toBe(1);
    const [apply] = await observed.evaluate(({ applies }) => applies);
    if (!isPlan(apply?.plan) || !isUuid(apply.requestId))
      throw new Error('Expected the journal apply plan and its original requestId');
    expect(apply.requestId).toBe(apply.messageId);
    expect(apply.plan).toMatchObject({ origin: 'manual', v: 2, writes: [{ base }] });
    const { key, value } = apply.plan.writes[0]!;
    expect(key).toMatch(/^journal-entry:[\da-f-]{36}$/);
    await expect.poll(() => load(form(p), key)).toBe(value);
    return { key, value, requestId: apply.requestId };
  } finally {
    await observed.evaluate(({ stop }) => {
      stop();
    });
    await observed.dispose();
  }
}

export function version(write: Write) {
  const { at, ver, createdAt } = JSON.parse(write.value) as Version;
  expect(ver).toMatch(/^[\da-f-]{36}$/);
  return { at, ver, createdAt };
}

export async function expectValue(p: StandProfile, write: Write, timeout?: number) {
  const { key } = write;
  await expect
    .poll(
      async () => {
        const raw = await load(form(p), key);
        return raw === null ? null : { raw, ver: (JSON.parse(raw) as Version).ver };
      },
      timeout === undefined ? undefined : { timeout },
    )
    .toEqual({ raw: write.value, ver: version(write).ver });
}

const addressOf = (write: Write): JournalCaptureAddressV1 => ({
  requestId: write.requestId,
  key: write.key,
  ver: version(write).ver,
});

function receiptReader(p: StandProfile, address: JournalCaptureAddressV1) {
  // Keep the binding in this iframe, including when checking revocation after import.
  return form(p).evaluateHandle(async (_body, target) => {
    const api = PluginAPI;
    const capability = await api.getJournalProfileCapability?.();
    const getReceipt = api.getJournalSaveReceipt?.bind(api);
    if (
      capability?.version !== 1 ||
      capability.state !== 'ready' ||
      capability.sync !== 'ready' ||
      !getReceipt
    )
      throw new Error('Expected the live journal receipt API V1 in the author iframe');
    const { binding } = capability;
    return () => getReceipt(binding, target);
  }, address);
}

export async function confirmJournal(
  p: StandProfile,
  write: Write,
  effect: 'entry' | 'tombstone' = 'entry',
) {
  const address = addressOf(write);
  const read = await receiptReader(p, address);
  try {
    let savedAt = NaN;
    await expect(async () => {
      await host.sync(form(p));
      const reply = await read.evaluate((receipt) => receipt());
      expect(reply).toEqual({ address, sync: 'ok', receipt: host.receipt(write.value) });
      if (reply.receipt.state !== 'saved' || !Number.isFinite(reply.receipt.savedAt))
        throw new Error('Expected a finite server save time');
      savedAt = reply.receipt.savedAt;
      expect(savedAt).toBeGreaterThan(0);
    }).toPass({ timeout: 20_000 });
    expect((await host.status(form(p), [write.key])).keys[write.key]).toEqual({ state: 'unknown' });
    await expectValue(p, write);
    if (effect === 'entry') {
      const zone = await form(p).evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
      const text = 'Сохранено в ' + formatSaveTime(savedAt, zone);
      const status = p.frame.getByRole('status').filter({ hasText: saved });
      await expect(status).toHaveText(text);
      await expect(status).toBeVisible();
    }
  } finally {
    await read.dispose();
  }
}

export async function rotate(p: StandProfile, write: Write, releaseDraft: () => Promise<void>) {
  const address = addressOf(write);
  const read = await receiptReader(p, address);
  try {
    const before = await host.deviceId(p.page);
    if (!before) throw new Error('Expected the committed test client ID before import');
    const releaseOnTransition = async () => {
      try {
        await expect
          .poll(() =>
            form(p).evaluate(async () => {
              const capability = await PluginAPI.getJournalProfileCapability?.();
              return capability?.state === 'closed' && capability.reason === 'transition';
            }),
          )
          .toBe(true);
        await expect(p.page).toHaveURL(/#\/config$/);
      } finally {
        await releaseDraft();
      }
    };
    await Promise.all([exportAndImport(p.page), releaseOnTransition()]);
    await expect
      .poll(async () => {
        const after = await host.deviceId(p.page);
        return Boolean(after && after !== before);
      })
      .toBe(true);
    await expect
      .poll(() => read.evaluate((receipt) => receipt()))
      .toEqual(expect.objectContaining({ address, receipt: { state: 'unknown' } }));
    await expect(p.frame.locator('#app > *').first()).toBeVisible();
    await expect(p.frame.getByText(saved)).toHaveCount(0);
    await expectValue(p, write);
  } finally {
    await read.dispose();
  }
}
