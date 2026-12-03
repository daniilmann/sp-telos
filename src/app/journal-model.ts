import { goalRecords } from './commands';
import { journalRows } from '../core/journal-entries';
import { buildPlan, classifyPlan } from '../core/plan';
import {
  decodeRecord,
  isBaseKey,
  isRecordKeyOfKind,
  isUuid,
  JOURNAL_ENTRY_PREFIX,
  MAX_RECORD_BYTES,
  recordByteLength,
  type JournalLink,
  type DecodedRecord,
} from '../core/records';
import type { BaseReferences } from '../platform/base-references';
import type { Draft } from '../platform/draft-store';
import type { ReadSnapshot } from '../platform/facade';

export type JournalAccess = 'memory' | 'local' | 'ready';

export interface JournalFields {
  readonly text: string;
  readonly link?: JournalLink | undefined;
}

export interface JournalDraft extends Draft {
  readonly intentId: string;
  readonly fields: JournalFields & {
    readonly createdAt?: number;
  } & Draft['fields'];
}

export function journalLink(value: unknown): JournalLink | undefined {
  if (
    isRecordKeyOfKind(value, 'annual-goal') ||
    isRecordKeyOfKind(value, 'objective') ||
    isBaseKey(value, 'task')
  )
    return value as JournalLink;
  return undefined;
}

export function journalDraft(draft?: Draft): JournalDraft | undefined {
  if (!draft || !isUuid(draft.intentId) || typeof draft.fields.text !== 'string') return;
  const { text, link, createdAt } = draft.fields;
  const parsedLink = journalLink(link);
  if (link !== undefined && !parsedLink) return;
  if (
    createdAt !== undefined &&
    (typeof createdAt !== 'number' || !Number.isInteger(createdAt) || Math.abs(createdAt) > 8.64e15)
  )
    return;
  return {
    ...draft,
    intentId: draft.intentId,
    fields: {
      text,
      ...(typeof createdAt === 'number' && { createdAt }),
      ...(parsedLink && { link: parsedLink }),
    },
  };
}

export function journalRowsFrom(snapshot: ReadSnapshot) {
  return journalRows(
    Object.entries(snapshot.entries).flatMap(([key, value]) => {
      const decoded = decodeRecord(key, value);
      return decoded.ok ? [{ ...decoded.value, key }] : [];
    }),
  );
}

export function journalReferenceOptions(snapshot: ReadSnapshot, references: BaseReferences) {
  const options: Record<string, { title: string }> = { ...references.tasks };
  for (const [key, record] of Object.entries(goalRecords(snapshot))) {
    if (record.kind === 'annual-goal' || record.kind === 'objective')
      options[key] = { title: record.statement };
  }
  return options;
}

export function journalTarget(snapshot: ReadSnapshot, key: string): DecodedRecord | undefined {
  const decoded = decodeRecord(key, snapshot.entries[key] ?? '');
  return decoded.ok ? decoded.value : undefined;
}

export function journalLive(snapshot: ReadSnapshot, key: string) {
  const value = journalTarget(snapshot, key);
  return value && 'kind' in value && value.kind === 'journal-entry' ? value : undefined;
}

export const incompleteSnapshot = 'Список дневника неполный. Повторите обновление.';
export const localFailure = 'Не удалось записать черновик на этом устройстве.';
export const memoryOnly =
  'Ввод доступен только в этом открытом окне. Основа не предоставила хранилище дневника.';
export const syncPaused = 'Черновик на этом Mac. Синхронизация не подтверждена.';
export const blankText = 'Введите непустой текст.';
const tooLarge = 'Запись превышает 262 144 байта.';
export const baseChanged = 'Сохранённая версия изменилась. Выберите, что открыть.';
export const baseMissing = 'Сохранённая запись отсутствует или удалена.';
export const wipeChanged =
  'Контекст сохранения изменился. Перечитайте данные и явно сохраните черновик.';
export function journalReadIssue(state: ReadSnapshot, key: string) {
  if (state.readOnlyReason) return state.readOnlyReason;
  if (state.unreadKeys?.includes(key)) return incompleteSnapshot;
  if (
    state.journalIncomplete &&
    !state.unreadKeys?.some((unread) => unread.startsWith(JOURNAL_ENTRY_PREFIX))
  )
    return incompleteSnapshot;
  return undefined;
}

export const referenceMissing =
  'Новая связь недоступна. Можно повторить или сохранить текст без новой связи.';

export function journalPlan(
  key: string,
  draft: JournalDraft | undefined,
  createdAt: number,
  base: string,
  at: number,
  newId: () => string,
) {
  const record = draft
    ? {
        kind: 'journal-entry' as const,
        text: draft.fields.text,
        createdAt,
        ...(draft.fields.link && { link: draft.fields.link }),
      }
    : { deleted: true as const };
  const plan = buildPlan('manual', [{ key, base, record }], { at, newId });
  const [write] = plan.writes;
  if (!write) throw new Error('Expected one journal write');
  return { plan, write };
}

export function validateJournalPlan(snapshot: ReadSnapshot, plan: ReturnType<typeof journalPlan>) {
  if (recordByteLength(plan.write.value) > MAX_RECORD_BYTES) return tooLarge;
  if (!classifyPlan(snapshot, plan.plan).ok) return 'Не удалось подготовить запись дневника.';
  return undefined;
}
