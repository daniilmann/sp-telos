import type { Page } from '@playwright/test';

export const reason = '  Причина до перезапуска  ';
export const token = 'stored-token';

export async function seedReason(page: Page, taskId: string, hold = false) {
  await page.evaluate(
    async ({ key, hold, input }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open('sp-telos-drafts', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('drafts');
        open.onsuccess = () => {
          resolve(open.result);
        };
        open.onerror = () => {
          reject(open.error ?? new Error('Cannot open draft database'));
        };
      });
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('drafts', 'readwrite');
        tx.oncomplete = () => {
          resolve();
        };
        tx.onabort = () => {
          reject(tx.error ?? new Error('Cannot seed the draft'));
        };
        tx.objectStore('drafts').put(
          { fields: { input }, at: 1, baseVer: input.expectedToken },
          key,
        );
      });
      db.close();
      if (!hold) return;
      const get = IDBObjectStore.prototype.get;
      const callbacks: [EventListener, Event][] = [];
      let released = false;
      const release = () => {
        released = true;
        for (const [callback, event] of callbacks) callback(event);
        IDBObjectStore.prototype.get = get;
      };
      IDBObjectStore.prototype.get = function (this: IDBObjectStore, requested) {
        const request = get.call(this, requested);
        if (requested === key && this.transaction.mode === 'readonly') {
          const transaction = this.transaction;
          Object.defineProperty(transaction, 'oncomplete', {
            set(handler: EventListener) {
              transaction.addEventListener('complete', deliver);
              function deliver(event: Event) {
                if (released) handler(event);
                else callbacks.push([handler, event]);
              }
            },
          });
        }
        return request;
      };
      window.addEventListener('release-draft-read', release, { once: true });
    },
    {
      hold,
      key: `weekly:${taskId}`,
      input: { id: 'existing', revision: 'original', kind: 'cancel', expectedToken: token, reason },
    },
  );
}

export async function readReason(page: Page, taskId: string): Promise<unknown> {
  return page.evaluate(async (key) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('sp-telos-drafts', 1);
      open.onsuccess = () => {
        resolve(open.result);
      };
      open.onerror = () => {
        reject(open.error ?? new Error('Cannot open draft database'));
      };
    });
    try {
      return await new Promise<unknown>((resolve, reject) => {
        const tx = db.transaction('drafts', 'readonly');
        const request: IDBRequest<unknown> = tx.objectStore('drafts').get(key);
        tx.oncomplete = () => {
          resolve(request.result);
        };
        tx.onabort = () => {
          reject(tx.error ?? new Error('Cannot read the draft'));
        };
      });
    } finally {
      db.close();
    }
  }, `weekly:${taskId}`);
}

export async function abortNextReasonRead(page: Page, taskId: string) {
  await page.evaluate((key) => {
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (this: IDBObjectStore, requested) {
      const request = get.call(this, requested);
      if (requested === key && this.transaction.mode === 'readonly') {
        IDBObjectStore.prototype.get = get;
        queueMicrotask(() => {
          this.transaction.abort();
        });
      }
      return request;
    };
  }, `weekly:${taskId}`);
}

export async function abortNextIntentRetirement(page: Page, taskId: string) {
  await page.evaluate((key) => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, value: unknown, requested) {
      const request = put.call(this, value, requested);
      if (requested === key) {
        IDBObjectStore.prototype.put = put;
        queueMicrotask(() => {
          this.transaction.abort();
        });
      }
      return request;
    };
  }, `weekly:${taskId}`);
}
