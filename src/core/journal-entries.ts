import type { DecodedRecord, StoredJournalEntry } from './records';

type RecordRow = DecodedRecord & { readonly key: string };
type JournalRow = StoredJournalEntry & { readonly key: string };

export function journalRows(records: readonly RecordRow[]): JournalRow[] {
  return records
    .filter((record): record is JournalRow => 'kind' in record && record.kind === 'journal-entry')
    .sort((first, second) => {
      const byDate = second.createdAt - first.createdAt;
      return byDate || (first.key < second.key ? -1 : Number(first.key > second.key));
    });
}
