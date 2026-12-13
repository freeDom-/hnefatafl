import { api } from './api';
import { useI18n } from './i18n';
import type { Job } from './types';
import { jobName } from './trainingDashboardData';
import RenameDialog from './RenameDialog';

/**
 * Rename a training job's display metadata only. The job ID, output path,
 * checkpoint, training parameters, worker assignment and execution state are
 * never touched; the server persists a separate `name` field.
 */
export default function JobRenameDialog({
  job,
  onClose,
  onRenamed,
}: {
  job: Job;
  onClose: () => void;
  onRenamed: (job: Job) => void;
}) {
  const { t } = useI18n();
  return (
    <RenameDialog
      title={t('Rename training job')}
      closeLabel={t('Close rename training job')}
      nameLabel={t('Job name')}
      hint={t(
        'Renaming changes only the displayed job name. Its ID, checkpoint, parameters and execution are unchanged.',
      )}
      initialName={jobName(job)}
      onClose={onClose}
      onSave={async (name) =>
        onRenamed(await api<Job>(`/training/jobs/${job.id}`, { name }, 'PATCH'))
      }
    />
  );
}
