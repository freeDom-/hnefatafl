import { api } from './api';
import { useI18n } from './i18n';
import type { Model } from './types';
import RenameDialog from './RenameDialog';

export default function ModelRenameDialog({
  model,
  onClose,
  onRenamed,
}: {
  model: Model;
  onClose: () => void;
  onRenamed: () => void;
}) {
  const { t } = useI18n();
  return (
    <RenameDialog
      title={t('Rename model')}
      closeLabel={t('Close rename model')}
      nameLabel={t('Model name')}
      hint={t(
        'The model keeps its identity, rune and weights. Saved games and tournaments retain their recorded names.',
      )}
      initialName={model.name}
      onClose={onClose}
      onSave={async (name) => {
        await api(`/models/${model.id}`, { name }, 'PATCH');
        onRenamed();
      }}
    />
  );
}
