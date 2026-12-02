import type { AssistantKrDisplay, AssistantKrDisplayRow } from '../../core/assistant-kr-display';

export const krHistoryStatus: Record<AssistantKrDisplayRow['status'], string> = {
  offered: 'Предложено',
  deferred: 'Отложено',
  rejected: 'Отклонено',
  pending: 'Записано, ждём синхронизацию',
  applied: 'Применено',
  saved: 'Сохранено',
  deleted: 'Применено · факт удалён',
  incomplete: 'Данные неполны',
};

export function KrHistory({
  krKey,
  projection,
  live,
}: {
  readonly krKey: string;
  readonly projection: AssistantKrDisplay | undefined;
  readonly live: boolean;
}) {
  if (!projection || !live) return null;
  const rows = projection.history.filter(({ offered }) => offered.krRef === krKey);
  return (
    <>
      {projection.incomplete && <p role="status">Защищённые измерения прочитаны не полностью.</p>}
      {rows.length > 0 && (
        <details>
          <summary>Журнал предложений</summary>
          <ul class="list">
            {rows.map(({ proposalId, status, offered, decision }) => (
              <li key={proposalId}>
                <div>{krHistoryStatus[status]}</div>
                <div>Предложение · {offered.value}</div>
                {decision?.status === 'approved' && (
                  <div>Решение владельца · {decision.approvedValue}</div>
                )}
                {decision?.status === 'rejected' && <div>Решение владельца · отказ</div>}
                {decision?.status === 'deferred' && <div>Решение владельца · отложено</div>}
                <div class="text-muted">
                  Фрагмент {offered.quoteRef.start}–{offered.quoteRef.end} ·{' '}
                  {offered.agent.providerId} / {offered.agent.model}
                </div>
                <time dateTime={new Date(offered.at).toISOString()}>
                  {new Date(offered.at).toLocaleString('ru-RU')}
                </time>
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}
