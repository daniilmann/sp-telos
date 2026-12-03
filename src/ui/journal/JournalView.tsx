import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { LeaveChoice } from '../../app/commands';
import type { JournalEditor, JournalViewState } from '../../app/journal-editor';
import { journalLink, memoryOnly, syncPaused } from '../../app/journal-model';
import { saveMessage } from '../../app/save-status';
import { ReferencePicker, type ReferenceOptions } from '../../ui/links/ReferencePicker';

interface Props {
  readonly editor: JournalEditor;
  readonly view: JournalViewState;
  readonly references: ReferenceOptions;
  readonly refresh: () => void;
  readonly leave: (choice?: LeaveChoice) => void;
}

const leaveLabels = {
  retry: 'Повторить',
  stay: 'Остаться',
  discard: 'Уйти без черновика',
};

const literal = { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } as const;

function referenceTitle(link: string, references: ReferenceOptions) {
  return references[link]?.title ?? 'Недоступно';
}

export function JournalView({ editor, view, references, refresh, leave }: Props) {
  const { entry, drafts, entries, incomplete, readOnly, loaded, opening } = view;
  return (
    <>
      <header class="page-header">
        <h1>Дневник</h1>
        <button type="button" class="btn-text" onClick={refresh}>
          Обновить
        </button>
      </header>
      {incomplete && <p role="status">Список дневника неполный.</p>}
      {readOnly && <p class="callout callout--warning">{readOnly}</p>}
      {view.draftListFailed && <p role="status">Не удалось обновить список черновиков.</p>}
      {entry ? (
        <JournalForm
          key={entry.key}
          editor={editor}
          view={view}
          entry={entry}
          references={references}
          leave={leave}
        />
      ) : (
        <>
          {!loaded ? (
            <p role="status">Загрузка…</p>
          ) : (
            view.access === 'memory' && <p role="status">{memoryOnly}</p>
          )}
          <div class="row">
            <button
              type="button"
              disabled={!loaded || opening}
              onClick={() => {
                void editor.open();
              }}
            >
              Новая запись
            </button>
          </div>
          {drafts.length > 0 && (
            <ul class="list" aria-label="Черновики">
              {drafts.map(({ key, text }) => (
                <li class="list-item" key={key}>
                  <button
                    type="button"
                    disabled={opening}
                    onClick={() => {
                      void editor.open(key);
                    }}
                  >
                    Продолжить черновик
                  </button>
                  {text && (
                    <span style={literal}>
                      {text.slice(0, 80)}
                      {text.length > 80 && '…'}
                    </span>
                  )}
                  <button
                    type="button"
                    class="btn-text"
                    onClick={() => {
                      void editor.discard(key);
                    }}
                  >
                    Удалить черновик
                  </button>
                </li>
              ))}
            </ul>
          )}
          {loaded && entries.length === 0 && !incomplete && <p>Записей пока нет.</p>}
          <ul class="list" aria-label="Записи дневника">
            {entries.map(({ key, text, createdAt, link }) => (
              <li class="list-item" key={key}>
                <button
                  type="button"
                  class="btn-text"
                  style={literal}
                  disabled={opening}
                  onClick={() => {
                    void editor.open(key);
                  }}
                >
                  {text}
                </button>
                <time dateTime={new Date(createdAt).toISOString()}>
                  {new Date(createdAt).toLocaleString('ru-RU')}
                </time>
                {link && <span class="text-muted">{referenceTitle(link, references)}</span>}
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

function statusLine(view: JournalViewState) {
  if (view.delivery.state === 'saved') return saveMessage(view.delivery);
  if (view.message) return view.message;
  if (view.local === 'pending') return 'Записывается черновик…';
  if (view.delivery.state === 'unknown')
    return 'Исход передачи неизвестен. Черновик остаётся на этом Mac.';
  if (view.transferring && view.delivery.state === 'pending') return 'Передаётся…';
  if (view.local === 'committed' && (view.delivered || view.access === 'local')) return syncPaused;
  if (view.local === 'committed') return 'Черновик на этом Mac.';
  return view.delivery.state === 'changed' ? undefined : saveMessage(view.delivery);
}

function JournalForm({
  editor,
  view,
  entry,
  references,
  leave,
}: Omit<Props, 'refresh'> & { readonly entry: NonNullable<JournalViewState['entry']> }) {
  const text = useRef<HTMLTextAreaElement>(null);
  const [showLink, setShowLink] = useState(Boolean(entry.link));
  useLayoutEffect(() => {
    text.current?.focus();
  }, []);
  const status = statusLine(view);
  return (
    <section class="stack">
      <header class="page-header">
        <h2>Запись дневника</h2>
        <button
          type="button"
          class="btn-text"
          onClick={() => {
            leave();
          }}
        >
          К списку
        </button>
      </header>
      <label class="field">
        <span>Текст записи</span>
        <textarea
          ref={text}
          rows={8}
          value={entry.text}
          onInput={(event) => {
            editor.input({ text: event.currentTarget.value, link: entry.link });
          }}
        />
      </label>
      {showLink || entry.link ? (
        <ReferencePicker
          label="Связь"
          options={references}
          value={entry.link ?? ''}
          placeholder="Без связи"
          change={(key) => {
            editor.input({ text: entry.text, link: journalLink(key) });
          }}
        />
      ) : (
        <button
          type="button"
          class="btn-text"
          onClick={() => {
            setShowLink(true);
          }}
        >
          Добавить связь
        </button>
      )}
      {status && <p role="status">{status}</p>}
      {view.savedEntry && (
        <div class="stack">
          <h3>Сохранённая версия</h3>
          <p style={literal}>{view.savedEntry.text}</p>
          {view.savedEntry.link && <span>{referenceTitle(view.savedEntry.link, references)}</span>}
          <div class="row">
            <button
              type="button"
              onClick={() => {
                void editor.resolveConflict('saved');
              }}
            >
              Открыть сохранённую версию
            </button>
            <button
              type="button"
              onClick={() => {
                void editor.resolveConflict('apply');
              }}
            >
              Применить черновик к текущей версии
            </button>
          </div>
        </div>
      )}
      {view.conflict === 'missing' && view.local !== 'idle' && (
        <button
          type="button"
          disabled={view.access === 'memory'}
          onClick={() => {
            void editor.resolveConflict('restore');
          }}
        >
          Восстановить как новую запись
        </button>
      )}
      {view.leaveChoices && (
        <div class="row">
          {view.leaveChoices.map((choice) => (
            <button
              type="button"
              key={choice}
              onClick={() => {
                leave(choice);
              }}
            >
              {leaveLabels[choice]}
            </button>
          ))}
        </div>
      )}
      {!view.leaveChoices && (
        <div class="row">
          {view.canRetry && !view.conflict && (
            <button
              type="button"
              onClick={() => {
                void editor.retry();
              }}
            >
              {view.delivery.state === 'changed' && view.local === 'committed'
                ? 'Сохранить'
                : 'Повторить'}
            </button>
          )}
          {view.canSaveText && (
            <button
              type="button"
              onClick={() => {
                void editor.saveWithoutNewLink();
              }}
            >
              Сохранить текст без новой связи
            </button>
          )}
          {view.canDelete && <RemoveEntry editor={editor} deleting={view.deleting} />}
        </div>
      )}
    </section>
  );
}

function RemoveEntry({ editor, deleting }: Pick<Props, 'editor'> & { readonly deleting: boolean }) {
  const [confirming, setConfirming] = useState(false);
  if (!confirming) {
    return (
      <button
        type="button"
        class="btn-text"
        disabled={deleting}
        onClick={() => {
          setConfirming(true);
        }}
      >
        Удалить запись
      </button>
    );
  }
  return (
    <>
      <button
        type="button"
        class="btn-danger"
        onClick={() => {
          setConfirming(false);
          void editor.removeEntry();
        }}
      >
        Удалить
      </button>
      <button
        type="button"
        class="btn-text"
        onClick={() => {
          setConfirming(false);
        }}
      >
        Отмена
      </button>
    </>
  );
}
