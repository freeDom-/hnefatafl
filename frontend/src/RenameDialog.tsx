import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { errorMessage } from './api';
import { useI18n } from './i18n';
import { notify } from './notifications';

/**
 * Shared chrome for the training-job and model rename dialogs: a modal with a
 * validated, trimmed name field, a busy guard that blocks dismissal while a
 * save is in flight, and an error notice that keeps the entered text so the
 * user can retry. Titles, labels and hints are translated by the caller so
 * each dialog keeps its own i18n keys.
 */
export default function RenameDialog({
  title,
  closeLabel,
  nameLabel,
  hint,
  initialName,
  onSave,
  onClose,
}: {
  title: string;
  closeLabel: string;
  nameLabel: string;
  hint: string;
  initialName: string;
  onSave: (name: string) => Promise<unknown>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(initialName);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const dismiss = () => {
    if (!saving.current) onClose();
  };
  // Close before React detaches the dialog so the browser restores opener focus.
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const next = name.trim();
    if (saving.current || !next || next.length > 100) return;
    saving.current = true;
    setBusy(true);
    try {
      await onSave(next);
    } catch (error) {
      // Keep the entered text so the user can retry after a failure.
      notify.error(errorMessage(error));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };
  return (
    <dialog
      ref={ref}
      className="modal model-rename-dialog"
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
    >
      <form onSubmit={submit}>
        <div className="modal-top">
          <h2>{title}</h2>
          <button
            type="button"
            className="icon-button"
            aria-label={closeLabel}
            disabled={busy}
            onClick={dismiss}
          >
            ×
          </button>
        </div>
        <label>
          {nameLabel}
          <input
            autoFocus
            required
            maxLength={100}
            value={name}
            disabled={busy}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <p className="subtle">{hint}</p>
        <div className="modal-actions">
          <button type="button" className="button secondary" disabled={busy} onClick={dismiss}>
            {t('Cancel')}
          </button>
          <button type="submit" className="button primary" disabled={busy || !name.trim()}>
            {busy ? t('Saving…') : t('Save name')}
          </button>
        </div>
      </form>
    </dialog>
  );
}
