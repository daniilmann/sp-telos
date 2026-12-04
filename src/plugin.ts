// Entry of plugin.js: an es2020 IIFE script.
import type { WeeklyIntentRequest } from '@super-productivity/plugin-api';
import { isApplyingQuery, isCommand, isCompatibilityQuery } from './app/commands';
import { isObject } from './core/records';
import { isJournalCommand } from './app/journal-apply';
import {
  apply,
  applyJournal,
  checkCompatibility,
  validateJournalBinding,
} from './platform/sp-facade';

const compatibilityFailure = 'Только чтение. Не удалось проверить совместимость основы.';

async function compatibilityReason(): Promise<string | null> {
  try {
    const { readOnlyReason } = await checkCompatibility();
    return readOnlyReason ?? null;
  } catch {
    return compatibilityFailure;
  }
}

const startup = new Promise<void>((resolve) => {
  const checkStartup = async () => {
    await compatibilityReason();
    resolve();
  };
  if (typeof PluginAPI.onReady === 'function') PluginAPI.onReady(checkStartup);
  else void checkStartup();
});

let tail = startup;
const applying = new Set<string>();
const editCooldowns = new Map<string, Promise<void>>();

function enqueue<T>(run: () => Promise<T>): Promise<T> {
  const result = tail.then(run);
  tail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

if (typeof PluginAPI.onWeeklyMessage === 'function') {
  PluginAPI.onWeeklyMessage((message, context) => {
    if (!isObject(message) || message.cmd !== 'weeklyTaskIntent')
      return Promise.reject(new Error('Некорректная команда плагина.'));
    // The host binds the original iframe window and bridge generation before forwarding the body.
    if (!context?.isCurrent()) return Promise.reject(new Error('weeklyTaskUnavailable'));
    // The host has parsed the DTO and will compare it with the original before admission.
    const { mode, intent } = message as unknown as WeeklyIntentRequest;
    return context.runWeeklyIntent({ mode, intent }, (run) =>
      enqueue(async () => {
        if (!context.isCurrent()) throw new Error('weeklyTaskUnavailable');
        const { readOnlyReason } = await checkCompatibility();
        if (readOnlyReason) throw new Error(readOnlyReason);
        if (!context.isCurrent()) throw new Error('weeklyTaskUnavailable');
        return run();
      }),
    );
  });
}

if (typeof PluginAPI.onMessage === 'function') {
  PluginAPI.onMessage((message, context) => {
    if (isCompatibilityQuery(message)) return startup.then(compatibilityReason);
    if (isApplyingQuery(message)) return Promise.resolve(applying.has(message.requestId));
    if (!isCommand(message)) return Promise.reject(new Error('Некорректная команда плагина.'));

    const { requestId } = message;
    if (requestId !== undefined) {
      if (applying.has(requestId))
        return Promise.reject(new Error('План с таким идентификатором уже выполняется.'));
      applying.add(requestId);
    }
    const binding = context?.journalBinding;
    const admission = isJournalCommand(message)
      ? validateJournalBinding(binding)
      : Promise.resolve(false);
    return enqueue(async () => {
      try {
        return isJournalCommand(message)
          ? await applyJournal(message, binding, admission, editCooldowns)
          : await apply(message.plan, message, editCooldowns);
      } finally {
        if (requestId !== undefined) applying.delete(requestId);
      }
    });
  });
}

PluginAPI.registerMenuEntry({
  label: 'SP Telos',
  icon: 'flag',
  onClick: () => {
    PluginAPI.showIndexHtmlAsView();
  },
});
