// Iframe side of the PLUGIN_MESSAGE bridge to plugin.js.
import type { ApplyingQuery, Command, CompatibilityQuery } from '../app/commands';
import type { Plan } from '../core/plan';
import {
  readJournalApplyResponse,
  type JournalApplyCommand,
  type JournalApplyOutcome,
} from '../app/journal-apply';
import {
  createHostFacade,
  enumerationTimeout,
  newId,
  type EditorFacade,
  type HandoffObserver,
  type PlanHandoff,
  type ReadSnapshot,
} from './facade';
import type { WeeklyIntentReply, WeeklyIntentRequest } from './weekly-task-api';
import { bindWeeklyIntentMethods, bindWeeklyTaskReader } from './weekly-tasks';

const TIMEOUT_MS = 30_000;
const INCOMPLETE_MS = 60_000;
const DOCUMENT_BINDING_ATTRIBUTE = 'data-sp-save-document';

interface SendOptions {
  readonly onIncomplete?: HandoffObserver;
  readonly onReread?: (snapshot: ReadSnapshot) => void;
}

// The host validates the full wire command before accepting it into the queue.
type ApplyRequest = Omit<Command, 'expectedWipe' | 'byteCheck'> & {
  readonly expectedWipe?: unknown;
  readonly byteCheck?: unknown;
};

interface Reply {
  readonly type?: unknown;
  readonly messageId?: unknown;
  readonly documentBinding?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
}

interface BoundDocument {
  readonly document: Document;
  readonly binding: string;
}

const pending = new Map<
  string,
  { readonly origin: BoundDocument | undefined; readonly complete: (reply: Reply) => void }
>();

function readDocumentBinding(document: Document): string | undefined {
  const root = document.documentElement as HTMLElement | null;
  return root?.getAttribute(DOCUMENT_BINDING_ATTRIBUTE) ?? undefined;
}

function requestDocument(): BoundDocument | undefined {
  // Older hosts stamp the document for save-state calls but do not echo it for MESSAGE.
  if (
    typeof PluginAPI === 'undefined' ||
    typeof PluginAPI.getJournalProfileCapability !== 'function'
  )
    return;
  const document = window.document;
  const binding = readDocumentBinding(document);
  if (binding) return { document, binding };
}

function isLiveDocument({ document, binding }: BoundDocument): boolean {
  const frame = window.frameElement;
  return (
    frame?.isConnected === true &&
    'contentDocument' in frame &&
    frame.contentDocument === document &&
    readDocumentBinding(document) === binding
  );
}

window.addEventListener('message', (event: MessageEvent<Reply | null>) => {
  if (event.source !== window.parent) return;
  const data = event.data;
  if (
    !data ||
    typeof data.messageId !== 'string' ||
    (data.type !== 'PLUGIN_MESSAGE_RESPONSE' && data.type !== 'PLUGIN_MESSAGE_ERROR')
  ) {
    return;
  }
  const request = pending.get(data.messageId);
  if (!request || data.documentBinding !== request.origin?.binding) return;
  if (request.origin && !isLiveDocument(request.origin)) return;
  pending.delete(data.messageId);
  request.complete(data);
});

export function send(message: ApplyRequest, options?: SendOptions): Promise<PlanHandoff>;
export function send(message: CompatibilityQuery | ApplyingQuery): Promise<unknown>;
export function send(
  message: ApplyRequest | CompatibilityQuery | ApplyingQuery,
  options: SendOptions = {},
): Promise<unknown> {
  return sendRequest(message, options);
}

export async function readCompatibleSnapshot(raw: Promise<ReadSnapshot>): Promise<ReadSnapshot> {
  const failure = 'Только чтение. Не удалось проверить совместимость основы.';
  const compatibility = send({ cmd: 'compatibility' }).then(
    (reason) => {
      if (reason === null) return undefined;
      return typeof reason === 'string' && reason ? reason : failure;
    },
    () => failure,
  );
  const [result, reason] = await Promise.all([raw, compatibility]);
  const readOnlyReason =
    [result.readOnlyReason, reason].find((issue) => issue && issue !== enumerationTimeout) ??
    result.readOnlyReason ??
    reason;
  return readOnlyReason ? { ...result, readOnlyReason } : result;
}

export function sendJournalApply(command: JournalApplyCommand): {
  requestId: string;
  outcome: Promise<JournalApplyOutcome>;
} {
  const requestId = newId();
  const plan = { ...command.plan, writes: command.plan.writes.map((write) => ({ ...write })) };
  const outcome = sendRequest({ ...command, plan }, {}, requestId).then(
    (response): JournalApplyOutcome => ({
      ...readJournalApplyResponse(response, plan),
      requestId,
    }),
    (): JournalApplyOutcome => ({ kind: 'unknown', requestId }),
  );
  return { requestId, outcome };
}

function sendRequest(
  message: ApplyRequest | CompatibilityQuery | ApplyingQuery,
  options: SendOptions = {},
  journalRequestId?: string,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const messageId = journalRequestId ?? newId();
    const origin = requestDocument();
    const legacyApply = journalRequestId === undefined && message.cmd === 'apply';
    let timedOut = false;
    const deadline = setTimeout(() => {
      timedOut = true;
      reject(new Error('Состояние неизвестно'));
      if (legacyApply) {
        const keys = message.plan.writes.map(({ key }) => key);
        void createHostFacade()
          .read(keys)
          .then(options.onReread)
          .catch(() => {
            // The outcome is still unknown if the read also fails.
          });
      } else {
        pending.delete(messageId);
      }
    }, TIMEOUT_MS);
    const incomplete = legacyApply
      ? setTimeout(() => {
          pending.delete(messageId);
          const { onIncomplete } = options;
          if (onIncomplete === undefined) return;
          void sendRequest({ cmd: 'isApplying', requestId: messageId }).then(
            (isApplying) => {
              if (isApplying === true)
                onIncomplete('Запись не завершена — перезапустите приложение');
            },
            () => {
              // The outcome is still unknown if the status request fails.
            },
          );
        }, INCOMPLETE_MS)
      : undefined;

    pending.set(messageId, {
      origin,
      complete(reply) {
        clearTimeout(deadline);
        clearTimeout(incomplete);
        if (timedOut) return;
        if (reply.type === 'PLUGIN_MESSAGE_ERROR') {
          reject(new Error(typeof reply.error === 'string' ? reply.error : 'Ошибка записи плана.'));
        } else {
          resolve(reply.result);
        }
      },
    });
    try {
      const observer = options.onIncomplete;
      const body =
        message.cmd === 'apply'
          ? {
              ...message,
              requestId: messageId,
              ...(observer?.forceSync && { forceSync: true }),
              ...(observer?.paceEditing && { paceEditing: true }),
              ...(observer?.expectedWipe !== undefined && {
                expectedWipe: observer.expectedWipe,
              }),
              ...(observer?.byteCheck !== undefined && {
                byteCheck: observer.byteCheck,
              }),
            }
          : message;
      window.parent.postMessage(
        {
          type: 'PLUGIN_MESSAGE',
          messageId,
          ...(origin && { documentBinding: origin.binding }),
          message: body,
        },
        '*',
      );
    } catch (error) {
      pending.delete(messageId);
      clearTimeout(deadline);
      clearTimeout(incomplete);
      throw error;
    }
  });
}

export function createIframeFacade(options: SendOptions) {
  const weekly = bindWeeklyIntentMethods(PluginAPI);

  function apply(plan: Plan, onIncomplete?: HandoffObserver): Promise<PlanHandoff>;
  function apply(request: WeeklyIntentRequest): Promise<WeeklyIntentReply>;
  async function apply(plan: Plan | WeeklyIntentRequest, onIncomplete?: HandoffObserver) {
    if ('intent' in plan) {
      if (!weekly) throw new Error('weeklyTaskUnavailable');
      return weekly.sendWeeklyTaskIntent(plan, newId());
    }
    return send({ cmd: 'apply', plan }, onIncomplete ? { ...options, onIncomplete } : options);
  }

  const editor = { ...createHostFacade(), apply } satisfies EditorFacade;
  return {
    ...editor,
    readWeeklyOverview: bindWeeklyTaskReader(PluginAPI, weekly !== undefined),
    weekly: weekly && {
      readSaveState: weekly.getWeeklyTaskSaveState,
      applyWeeklyTaskSave: weekly.applyWeeklyTaskSave,
    },
  };
}
