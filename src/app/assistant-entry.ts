import { isRecordKeyOfKind } from '../core/records';

// Matches the optional member in the fork. The published API pin predates it.
export interface AssistantHost {
  readonly openAssistant?: (krRef?: string) => Promise<boolean>;
}

export async function requestAssistant(
  host: AssistantHost,
  selectedKrRef: string | undefined,
  availableKrRefs: ReadonlySet<string>,
): Promise<boolean> {
  try {
    if (selectedKrRef === undefined) return (await host.openAssistant?.()) === true;
    if (!isRecordKeyOfKind(selectedKrRef, 'kr') || !availableKrRefs.has(selectedKrRef)) {
      return false;
    }
    return (await host.openAssistant?.(selectedKrRef)) === true;
  } catch {
    return false;
  }
}
