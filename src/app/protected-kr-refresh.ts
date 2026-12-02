import { incompleteKrProjection, type KrProjection } from '../core/assistant-kr-projection';

export type KrProjectionReader = () => KrProjection;

const readIncomplete = () => incompleteKrProjection;

export function createProtectedKrRefresh(
  read: (() => Promise<KrProjectionReader>) | undefined,
  hasAssistant: boolean,
  publish: (read: KrProjectionReader | undefined) => void,
) {
  let latest = 0;
  let published: KrProjectionReader | undefined;
  const fallback = hasAssistant || read ? readIncomplete : undefined;

  function show(reader: KrProjectionReader | undefined) {
    if (reader === published) return;
    published = reader;
    publish(reader);
  }

  return {
    refresh(force = false) {
      const stamp = ++latest;
      show(force && fallback ? () => fallback() : fallback);
      if (read)
        void read().then((view) => {
          if (stamp !== latest) return;
          if (view() !== incompleteKrProjection) {
            show(() => (stamp === latest ? view() : incompleteKrProjection));
          }
        });
    },
    check() {
      if (published?.() === incompleteKrProjection) show(fallback);
    },
    close() {
      latest++;
      published = undefined;
    },
  };
}
