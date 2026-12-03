import type { Page } from '@playwright/test';
import {
  committedWrite,
  deviceId,
  draft,
  idb,
  load,
  saved,
  status,
  type pauseDraft,
} from './save-confirmation.fixtures';
import { expect, exportBackup, importBackup, test, type Stand, type StandProfile } from './stand';

const transition = { version: 1, state: 'closed', reason: 'transition' } as const;
type HeldDraft = Awaited<ReturnType<typeof pauseDraft>>;
type Write = { key: string; value: string };

export async function rotateBackup(
  profile: StandProfile,
  release: () => Promise<void>,
  options: { backupFile?: string; allowLegacy?: boolean; checkWaiting?: () => Promise<void> } = {},
) {
  const { page, frame } = profile;
  let importing: Promise<void> | undefined;
  try {
    await using observation = await frame.owner().evaluateHandle((element) => {
      const iframe = element as HTMLIFrameElement;
      const document = iframe.contentDocument;
      const child = iframe.contentWindow as Window & { PluginAPI: typeof PluginAPI };
      const api = child.PluginAPI;
      return {
        supported: typeof api.getJournalProfileCapability === 'function',
        read: () =>
          iframe.isConnected && iframe.contentDocument === document
            ? api.getJournalProfileCapability?.()
            : undefined,
      };
    });
    const backup = options.backupFile ?? (await exportBackup(page));
    if (options.allowLegacy && !(await observation.evaluate(({ supported }) => supported))) {
      await importBackup(page, backup);
      return 'legacy';
    }
    expect(await observation.evaluate(({ read }) => read())).toMatchObject({
      version: 1,
      state: 'ready',
      sync: 'ready',
    });
    importing = importBackup(page, backup);
    const closed = expect
      .poll(() => observation.evaluate(({ read }) => read()), { timeout: 8_000 })
      .toEqual(transition);
    expect(
      await Promise.race([closed.then(() => 'transition'), importing.then(() => 'imported')]),
      'V1 import reached the waiting state before completing',
    ).toBe('transition');
    expect(page.url()).toMatch(/#\/config$/);
    await options.checkWaiting?.();
  } finally {
    await release();
    await importing?.catch(() => undefined);
  }
  await importing;
  return 'v1';
}

export async function resumeVerifiedBackup(page: Page) {
  await page.locator('button.sync-btn').click({ button: 'right' });
  await page
    .locator('dialog-sync-cfg:visible')
    .getByRole('button', { name: 'Confirm backup and resume sync', exact: true })
    .click();
  const datasetChoice = page.getByRole('dialog', { name: 'This device already has data' });
  const synced = page.locator(
    'body:not(:has(mat-dialog-container)) button.sync-btn[data-sync-confirmation="remote"]:not(.is-in-progress):has(mat-icon[data-mat-icon-name="sync_done"])',
  );
  await expect(datasetChoice.or(synced)).toBeVisible({ timeout: 60_000 });
  if (await datasetChoice.isVisible()) {
    await expect(
      datasetChoice.getByRole('radio', { name: /use my account's tasks/i }),
    ).toBeChecked();
    await datasetChoice.getByRole('button', { name: 'Continue', exact: true }).click();
  }
  await expect(synced).toBeVisible({ timeout: 60_000 });
}

async function watchFirstPollAfterRotation(profile: StandProfile, key: string, originalId: string) {
  await profile.page.exposeBinding('readCommittedDeviceId', () => deviceId(profile.page));
  return profile.frame.owner().evaluateHandle(
    (element, input) => {
      const iframe = element as HTMLIFrameElement;
      const document = iframe.contentDocument;
      const { PluginAPI: api } = iframe.contentWindow as Window & { PluginAPI: typeof PluginAPI };
      const origin = api.getSyncedDataSaveState.bind(api);
      const { readCommittedDeviceId } = window as unknown as {
        readCommittedDeviceId(): Promise<string | undefined>;
      };
      const observed: {
        finished: boolean;
        result: Awaited<ReturnType<typeof origin>>['keys'][string] | undefined;
      } = { finished: false, result: undefined };
      api.getSyncedDataSaveState = async (keys) => {
        const watching = !observed.finished && keys.includes(input.key);
        const id = watching ? await readCommittedDeviceId() : undefined;
        const result = await origin(keys);
        if (id && id !== input.originalId && !observed.finished) {
          observed.finished = true;
          observed.result = result.keys[input.key];
        }
        return result;
      };
      return {
        observed,
        mounted: () => iframe.isConnected && iframe.contentDocument === document,
      };
    },
    { key, originalId },
  );
}

async function localBackupBaseline(page: Page) {
  const rows = await idb<{ source: string; op: { id: string; o: string; c: string } }[]>(
    page.locator('body'),
    'SUP_OPS',
    'ops',
    'all',
  );
  return rows?.reverse().find(({ source, op }) => source === 'local' && op.o === 'BACKUP_IMPORT')
    ?.op;
}

export async function checkConfirmationImport(
  stand: Stand,
  profile: StandProfile,
  write: Write,
  ver: string,
  statement: string,
  held: HeldDraft,
) {
  const { page, frame } = profile;
  const oldId = await deviceId(page);
  if (!oldId) throw new Error('Expected the committed client ID before import');
  const committed = await committedWrite(profile, write);
  expect(committed.clientId).toBe(oldId);
  const priorBaseline = await localBackupBaseline(page);
  const first = await watchFirstPollAfterRotation(profile, write.key, oldId);
  try {
    const mode = await rotateBackup(profile, held.release, {
      allowLegacy: true,
      checkWaiting: () =>
        test.step('Keep the committed version and client ID while import waits', async () => {
          expect(await held.read()).toMatchObject({ entered: true, released: false, outcome: '' });
          expect(await deviceId(page)).toBe(oldId);
          expect(await localBackupBaseline(page)).toEqual(priorBaseline);
          expect(await committedWrite(profile, write)).toEqual(committed);
        }),
    });
    await test.step('Verify the old draft committed and import installed the new baseline', async () => {
      if (mode === 'legacy') await expect.poll(held.read).toMatchObject({ outcome: 'complete' });
      else expect(await held.read()).toMatchObject({ outcome: 'complete' });
      const newId = await deviceId(page);
      expect(newId).toBeTruthy();
      expect(newId).not.toBe(oldId);
      const baseline = await localBackupBaseline(page);
      expect(baseline).toMatchObject({ c: newId });
      expect(baseline?.id).not.toBe(priorBaseline?.id);
    });
    await test.step('Observe revocation in the original form while it remains mounted', async () => {
      const readFirst = () =>
        first.evaluate(({ observed, mounted }) => ({ ...observed, mounted: mounted() }));
      await expect
        .poll(
          async () => {
            const { finished, mounted } = await readFirst();
            return finished || !mounted;
          },
          { timeout: 12_000 },
        )
        .toBe(true);
      const { finished, result, mounted } = await readFirst();
      if (finished) expect(result).toEqual({ state: 'unknown' });
      if (mounted) await expect(frame.getByText(saved)).toHaveCount(0);
      expect((await held.read()).deletes).toBe(0);
    });
  } finally {
    await first.dispose();
  }
  await page.close();
  return test.step('Verify the revoked receipt, exact value and retained draft after reopening', async () => {
    const imported = await stand.openPlugin(await profile.context.newPage());
    const body = imported.locator('body');
    expect((await status(body, [write.key])).keys).toEqual({ [write.key]: { state: 'unknown' } });
    expect(await load(body, write.key)).toBe(write.value);
    expect(await draft(body, write.key)).toMatchObject({ baseVer: ver, fields: { statement } });
    return imported;
  });
}
