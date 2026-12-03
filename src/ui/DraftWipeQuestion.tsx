import type { DraftWipeChoice, DraftWipeView } from '../app/draft-wipe';

interface Props {
  readonly view: DraftWipeView;
  readonly keys: readonly string[];
  readonly answer: (choice: DraftWipeChoice, question: DraftWipeView) => void;
  readonly retry: () => void;
}

const errors = {
  read: 'Не удалось прочитать черновики для очистки.',
  remove: 'Не удалось удалить все выбранные черновики.',
  mark: 'Не удалось сохранить отметку об очистке.',
};

export function DraftWipeQuestion({ view, keys, answer, retry }: Props) {
  if (view.phase === 'error')
    return (
      <section class="callout callout--warning" aria-label="Очистка черновиков">
        <p role="status">{errors[view.operation]}</p>
        <button type="button" onClick={retry}>
          Повторить
        </button>
      </section>
    );
  if (view.phase !== 'question') return null;
  return (
    <section class="callout callout--warning" aria-label="Очистка черновиков">
      <p>Все данные удалены на другом устройстве. Черновиков на этом устройстве: {view.count}.</p>
      <details>
        <summary>Показать список черновиков</summary>
        <ul>
          {keys.map((key) => (
            <li key={key}>{key}</li>
          ))}
        </ul>
      </details>
      <div class="row">
        <button
          type="button"
          onClick={() => {
            answer('keep', view);
          }}
        >
          Оставить
        </button>
        <button
          type="button"
          class="btn-danger"
          onClick={() => {
            answer('delete', view);
          }}
        >
          Удалить
        </button>
      </div>
    </section>
  );
}
