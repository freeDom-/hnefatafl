import { useId, useState } from 'react';
import { api, errorMessage } from './api';
import { FieldLabel } from './FieldTooltip';
import { useI18n } from './i18n';
import { formatDuration } from './trainingLiveProgress';
import { executionModes, executionNumbers, fixedTimeNote } from './tournamentExecution';
import type {
  TournamentExecution,
  TournamentExecutor,
  TournamentRunPerformance,
} from './tournamentTypes';

export default function TournamentExecutionFields({
  value,
  onChange,
  workerId,
  onWorker,
  disabled,
}: {
  value: TournamentExecution;
  onChange: (value: TournamentExecution) => void;
  workerId: string;
  onWorker: (id: string) => void;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const [workers, setWorkers] = useState<TournamentExecutor[] | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const toggle = () => {
    setExpanded(!expanded);
    if (expanded || workers || loading) return;
    setLoading(true);
    setError('');
    void api<TournamentExecutor[]>('/tournaments/executors')
      .then(setWorkers)
      .catch((failure) => setError(errorMessage(failure)))
      .finally(() => setLoading(false));
  };
  const devices =
    value.inference_backend === 'openvino'
      ? ['CPU', 'GPU', 'auto']
      : ['cpu', 'cuda', 'mps', 'auto'];
  if (!devices.includes(value.inference_device)) devices.push(value.inference_device);
  return (
    <>
      <button
        type="button"
        className="text-button advanced-toggle"
        aria-expanded={expanded}
        aria-controls={`${id}-panel`}
        onClick={toggle}
      >
        {t('Advanced execution settings')}
      </button>
      <fieldset
        id={`${id}-panel`}
        className="tournament-fields"
        hidden={!expanded}
        disabled={disabled}
      >
        <legend>{t('Tournament execution')}</legend>
        <div className="form-grid">
          <div className="training-field">
            <FieldLabel
              htmlFor={`${id}-mode`}
              label="Execution mode"
              tooltip="Automatic uses available CPU search processes for classical games and groups neural evaluations on CUDA and OpenVINO GPU. Sequential runs one game at a time for isolated timing comparisons."
            />
            <select
              id={`${id}-mode`}
              value={value.mode}
              onChange={(event) =>
                onChange({ ...value, mode: event.target.value as TournamentExecution['mode'] })
              }
            >
              {Object.entries(executionModes).map(([mode, label]) => (
                <option key={mode} value={mode}>
                  {t(label)}
                </option>
              ))}
            </select>
          </div>
          <div className="training-field">
            <FieldLabel htmlFor={`${id}-executor`} label="Tournament executor" />
            <select
              id={`${id}-executor`}
              value={workerId}
              onChange={(event) => onWorker(event.target.value)}
            >
              <option value="">{t('Local server')}</option>
              {workers?.map((worker) => (
                <option key={worker.id} value={worker.id}>
                  {worker.name}
                </option>
              ))}
            </select>
          </div>
          {(
            Object.entries(executionNumbers) as [
              keyof typeof executionNumbers,
              (typeof executionNumbers)[keyof typeof executionNumbers],
            ][]
          ).map(([key, [label, min, max, tooltip]]) => (
            <div className="training-field" key={key}>
              <FieldLabel htmlFor={`${id}-${key}`} label={label} tooltip={tooltip} />
              <input
                id={`${id}-${key}`}
                type="number"
                min={min}
                max={max}
                step={1}
                required
                value={Number.isNaN(value[key]) ? '' : value[key]}
                onChange={(event) => onChange({ ...value, [key]: event.target.valueAsNumber })}
              />
            </div>
          ))}
          <div className="training-field">
            <FieldLabel
              htmlFor={`${id}-backend`}
              label="Neural inference backend"
              tooltipKey="inference_backend"
            />
            <select
              id={`${id}-backend`}
              value={value.inference_backend}
              onChange={(event) => {
                const backend = event.target.value as TournamentExecution['inference_backend'];
                onChange({
                  ...value,
                  inference_backend: backend,
                  inference_device: backend === 'openvino' ? 'CPU' : 'cpu',
                });
              }}
            >
              <option value="pytorch">PyTorch</option>
              <option value="openvino">OpenVINO</option>
            </select>
          </div>
          <div className="training-field">
            <FieldLabel
              htmlFor={`${id}-device`}
              label="Inference device"
              tooltip="The selected executor must support this device. Automatic device selection uses that executor’s available hardware."
            />
            <select
              id={`${id}-device`}
              value={value.inference_device}
              onChange={(event) => onChange({ ...value, inference_device: event.target.value })}
            >
              {devices.map((device) => (
                <option key={device} value={device}>
                  {device === 'auto' ? t('Automatic') : device.toUpperCase()}
                </option>
              ))}
            </select>
          </div>
          <div className="training-field">
            <FieldLabel
              htmlFor={`${id}-cache`}
              label="Inference cache"
              tooltipKey="inference_cache_mode"
            />
            <select
              id={`${id}-cache`}
              value={value.inference_cache_mode}
              onChange={(event) =>
                onChange({
                  ...value,
                  inference_cache_mode: event.target
                    .value as TournamentExecution['inference_cache_mode'],
                })
              }
            >
              <option value="off">{t('Off')}</option>
              <option value="exact">{t('Exact')}</option>
            </select>
          </div>
        </div>
        {error && (
          <p role="status" className="form-error">
            {t(error)}
          </p>
        )}
        <p className="subtle">{t(fixedTimeNote)}</p>
      </fieldset>
    </>
  );
}

export function TournamentExecutionProgress({ progress }: { progress: TournamentRunPerformance }) {
  const { t, locale } = useI18n();
  const effective = progress.execution;
  if (!effective) return null;

  const number = (value: number, digits = 0) =>
    value.toLocaleString(locale, { maximumFractionDigits: digits });
  const settings = effective.inference_backend
    ? `${effective.inference_backend} · ${effective.inference_device} · ${effective.precision}`
    : 'CPU';
  return (
    <section aria-label={t('Tournament execution')}>
      <p className="subtle">
        {t(executionModes[effective.mode])} ·{' '}
        {t('{games} game slots · CPU thread limit {threads} · search process limit {workers}', {
          games: effective.concurrent_games,
          threads: effective.cpu_threads,
          workers: effective.search_workers,
        })}
        {` · ${settings}`}
        {effective.inference_backend &&
          ` · ${t('Maximum batch {size}', { size: effective.inference_batch_size })}`}
        {effective.inference_backend &&
          ` · ${t('Inference cache')} ${t(effective.inference_cache_mode === 'exact' ? 'Exact' : 'Off')}`}
      </p>
      <div className="form-grid">
        <span>
          {t('{active} active · {pending} pending · {unfinished} unfinished', {
            active: progress.active_games ?? 0,
            pending: progress.pending_games ?? 0,
            unfinished: progress.unfinished_games ?? 0,
          })}
        </span>
        {!!progress.failed_games && (
          <span>{t('{count} failed games', { count: progress.failed_games })}</span>
        )}
        {progress.elapsed_seconds !== undefined && (
          <span>
            {t('Elapsed {duration}', { duration: formatDuration(progress.elapsed_seconds) })}
          </span>
        )}
        {progress.eta_seconds != null && (
          <span>
            {t('About {duration} remaining', { duration: formatDuration(progress.eta_seconds) })}
          </span>
        )}
        {progress.games_per_hour !== undefined && (
          <span>{t('{count} games per hour', { count: number(progress.games_per_hour, 1) })}</span>
        )}
        {!!progress.inference_batch_size_average && (
          <span>
            {t('Mean inference batch {size} · {rate} positions/s', {
              size: number(progress.inference_batch_size_average, 2),
              rate: number(progress.neural_evaluations_per_second ?? 0, 1),
            })}
          </span>
        )}
        {progress.mean_inference_queue_seconds !== undefined && (
          <span>
            {t('Mean inference queue wait {ms} ms', {
              ms: number(progress.mean_inference_queue_seconds * 1000, 2),
            })}
          </span>
        )}
        {effective.inference_cache_mode === 'exact' &&
          progress.inference_cache_hit_rate !== undefined && (
            <span>
              {t('Inference cache hit rate {rate}', {
                rate: progress.inference_cache_hit_rate.toLocaleString(locale, {
                  style: 'percent',
                  maximumFractionDigits: 1,
                }),
              })}
            </span>
          )}
      </div>
      {effective.shared_time_limits && <p className="subtle">{t(fixedTimeNote)}</p>}
    </section>
  );
}
