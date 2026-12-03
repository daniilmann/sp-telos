import { WIPE_KEY } from '../../src/core/records';
import { button, form, load, pressEnter, snapshot } from './save-confirmation.fixtures';
import { expect, type StandProfile } from './stand';

export async function savedState(profile: StandProfile) {
  const body = form(profile);
  const [{ entries }, wipe] = await Promise.all([snapshot(body), load(body, WIPE_KEY)]);
  return { entries, wipe };
}

async function observeReview(profile: StandProfile) {
  return form(profile).evaluateHandle(() => {
    const listener = new AbortController();
    const state = { applies: 0, syncs: 0, localWrites: 0, reads: 0 };
    const host = window.parent;
    host.addEventListener(
      'message',
      (
        event: MessageEvent<{
          type?: string;
          message?: { cmd?: string };
        } | null>,
      ) => {
        if (event.origin !== location.origin || !Object.is(event.source, window)) return;
        if (event.data?.type === 'PLUGIN_MESSAGE' && event.data.message?.cmd === 'apply')
          state.applies++;
      },
      { signal: listener.signal },
    );
    const sync = PluginAPI.triggerSync;
    PluginAPI.triggerSync = (...args) => {
      state.syncs++;
      return sync.apply(PluginAPI, args);
    };
    const list = PluginAPI.listSyncedDataKeys;
    PluginAPI.listSyncedDataKeys = async (prefix) => {
      const keys = await list.call(PluginAPI, prefix);
      if (prefix === 'objective:') state.reads++;
      return keys;
    };
    const storage = Storage.prototype;
    const { setItem, removeItem, clear } = storage;
    storage.setItem = function (...args) {
      state.localWrites++;
      setItem.apply(this, args);
    };
    storage.removeItem = function (...args) {
      state.localWrites++;
      removeItem.apply(this, args);
    };
    storage.clear = function () {
      state.localWrites++;
      clear.call(this);
    };
    const { transaction } = IDBDatabase.prototype;
    IDBDatabase.prototype.transaction = function (...args) {
      if (args[1] === 'readwrite') state.localWrites++;
      return transaction.apply(this, args);
    };
    return {
      state,
      restore() {
        listener.abort();
        PluginAPI.triggerSync = sync;
        PluginAPI.listSyncedDataKeys = list;
        Object.assign(storage, { setItem, removeItem, clear });
        IDBDatabase.prototype.transaction = transaction;
      },
    };
  });
}

export async function readOnlyJourney(
  profile: StandProfile,
  journey: (refresh: () => Promise<void>) => Promise<void>,
) {
  const before = await savedState(profile);
  const observer = await observeReview(profile);
  const counts = () => observer.evaluate(({ state }) => state);
  try {
    await journey(async () => {
      const { reads } = await counts();
      const update = button(profile.frame, 'Обновить');
      await pressEnter(update);
      await expect.poll(async () => (await counts()).reads).toBeGreaterThan(reads);
      await expect(update).toBeFocused();
    });
    expect(await savedState(profile)).toEqual(before);
    expect(await counts()).toMatchObject({ applies: 0, syncs: 0, localWrites: 0 });
  } finally {
    await observer.evaluate((state) => {
      state.restore();
    });
    await observer.dispose();
  }
}
