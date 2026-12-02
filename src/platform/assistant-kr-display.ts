import {
  incompleteAssistantKrDisplay,
  type AssistantKrDisplay,
} from '../core/assistant-kr-display';
import type { AssistantHost } from '../app/assistant-entry';

// The released types predate this optional member. The host binds the callback
// to the live iframe and checks the transport before delivering its display DTO.
export interface AssistantKrDisplayHost extends AssistantHost {
  watchAssistantKrProjection?(
    receive: (snapshot: AssistantKrDisplay) => void,
    proposalId?: string,
  ): () => void;
}

export function watchAssistantKrDisplay(
  host: AssistantKrDisplayHost,
  publish: (snapshot: AssistantKrDisplay) => void,
  flush: (update: () => void) => void,
): () => void {
  const clear = () => {
    publish(incompleteAssistantKrDisplay);
  };
  if (typeof host.watchAssistantKrProjection !== 'function') {
    if (typeof host.openAssistant === 'function') clear();
    return () => undefined;
  }

  clear();
  let initial: AssistantKrDisplay | undefined;
  let stop: (() => void) | null | undefined;
  const receive = (next: AssistantKrDisplay) => {
    if (stop === null) return;
    if (stop === undefined) {
      initial = next;
      return;
    }
    if (next.revision === null) flush(clear);
    else if (next.incomplete)
      flush(() => {
        publish(next);
      });
    else publish(next);
  };
  try {
    const unsubscribe = host.watchAssistantKrProjection(receive);
    if (typeof unsubscribe === 'function') stop = unsubscribe;
  } catch {
    // The existing manual editor can still proceed when the display port fails.
  }
  stop ??= null;
  if (stop) window.addEventListener('pagehide', close, { once: true });
  if (initial) receive(initial);
  initial = undefined;

  function close() {
    const unsubscribe = stop;
    if (!unsubscribe) return;
    stop = null;
    window.removeEventListener('pagehide', close);
    flush(clear);
    unsubscribe();
  }
  return close;
}
