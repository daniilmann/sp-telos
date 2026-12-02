import { incompleteKrProjection, type KrProjection } from '../core/assistant-kr-projection';

export function createProtectedKrRefresh(
  read: (() => Promise<() => KrProjection>) | undefined,
  hasAssistant: boolean,
  publish: (view: KrProjection | undefined) => void,
) {
  let latest = 0;
  let previous: KrProjection | undefined;
  let evaluate: (() => KrProjection) | undefined;

  function show(view: KrProjection | undefined) {
    if (view === previous) return;
    previous = view;
    publish(view);
  }

  return {
    refresh() {
      const stamp = ++latest;
      evaluate = undefined;
      show(hasAssistant || read ? incompleteKrProjection : undefined);
      if (read)
        void read().then((view) => {
          if (stamp !== latest) return;
          evaluate = view;
          show(view());
        });
    },
    check() {
      if (evaluate) show(evaluate());
    },
    close() {
      latest++;
      evaluate = undefined;
    },
  };
}
