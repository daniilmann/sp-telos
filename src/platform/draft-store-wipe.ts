export function markEmptyDraftStore(
  database: IDBDatabase,
  storeName: string,
  key: string,
  version: string,
  expected: string | undefined,
  current: () => boolean,
  timeout: number,
): Promise<void> {
  return new Promise((resolve) => {
    const transaction = database.transaction(storeName, 'readwrite');
    const timer = setTimeout(() => {
      try {
        transaction.abort();
      } catch {
        // The transaction may have completed before its event was delivered.
      }
      resolve();
    }, timeout);
    const finish = () => {
      clearTimeout(timer);
      resolve();
    };
    transaction.onabort = finish;
    transaction.oncomplete = finish;
    const store = transaction.objectStore(storeName);
    const keys = store.getAllKeys();
    const marker: IDBRequest<unknown> = store.get(key);
    marker.onsuccess = () => {
      try {
        if (!current() || marker.result !== expected || keys.result.some((row) => row !== key))
          return;
        store.put(version, key).onsuccess = () => {
          if (!current()) transaction.abort();
        };
      } catch {
        transaction.abort();
      }
    };
  });
}
