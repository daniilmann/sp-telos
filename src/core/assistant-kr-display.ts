import type { KrHistoryRow, KrProjection, ProtectedMeasurement } from './assistant-kr-projection';
import type { AssistantDecision, AssistantOfferedRecord } from './assistant-kr-records';

// Structural subset of the protected records, matching the optional host API.
export interface AssistantKrDisplayRow extends Pick<KrHistoryRow, 'proposalId' | 'status'> {
  readonly offered: Pick<AssistantOfferedRecord, 'krRef' | 'value' | 'at' | 'quoteRef' | 'agent'>;
  readonly decision?: AssistantDecision;
}

export type AssistantKrDisplayMeasurement = Pick<
  ProtectedMeasurement,
  'key' | 'krKey' | 'proposalId' | 'value' | 'at' | 'confirmation'
>;

export interface AssistantKrDisplayProjection {
  readonly incomplete: boolean;
  readonly history: readonly AssistantKrDisplayRow[];
  readonly measurements: readonly AssistantKrDisplayMeasurement[];
}

export interface AssistantKrDisplay extends AssistantKrDisplayProjection {
  readonly revision: string | null;
}

export const incompleteAssistantKrDisplay: AssistantKrDisplay = {
  revision: null,
  incomplete: true,
  history: [],
  measurements: [],
};

export function toAssistantKrDisplayProjection({
  history,
  measurements,
  incomplete,
}: KrProjection): AssistantKrDisplayProjection {
  return {
    incomplete,
    history: history.map(({ proposalId, status, offered, decision }) => {
      const { krRef, value, at, quoteRef, agent } = offered;
      return {
        proposalId,
        status,
        offered: {
          krRef,
          value,
          at,
          quoteRef: { start: quoteRef.start, end: quoteRef.end },
          agent: { providerId: agent.providerId, model: agent.model },
        },
        ...(decision && {
          decision:
            decision.status === 'approved'
              ? { status: decision.status, approvedValue: decision.approvedValue }
              : { status: decision.status },
        }),
      };
    }),
    measurements: measurements.map(({ key, krKey, proposalId, value, at, confirmation }) => ({
      key,
      krKey,
      proposalId,
      value,
      at,
      confirmation,
    })),
  };
}
