import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { api, errorMessage } from './api';
import { FieldLabel } from './FieldTooltip';
import { useI18n } from './i18n';
import { formatDuration } from './trainingLiveProgress';
import {
  executionModes,
  executionNumbers,
  executionStrategies,
  fixedTimeNote,
} from './tournamentExecution';
import type {
  TournamentExecution,
  TournamentExecutor,
  TournamentPlayer,
  TournamentRunPerformance,
} from './tournamentTypes';
import type { DeviceInfo } from './types';

function devicesFor(backend: TournamentExecution['inference_backend'], capabilities?: DeviceInfo) {
  if (capabilities?.inference_backends && !capabilities.inference_backends.includes(backend)) {
    return [];
  }
  if (backend === 'openvino') {
    return (capabilities?.openvino_devices ?? []).filter((device) => device.available);
  }
  return [
    ...(capabilities?.cpu_available === false ? [] : [{ id: 'cpu', name: 'CPU' }]),
    ...(capabilities?.cuda_available ? (capabilities.devices ?? []) : []),
    ...(capabilities?.mps_available ? [{ id: 'mps', name: 'Apple MPS' }] : []),
  ];
}

export default function TournamentExecutionFields({
  value,
  onChange,
  workerId,
  onWorker,
  players,
  disabled,
}: {
  value: TournamentExecution;
  onChange: (value: TournamentExecution) => void;
  workerId: string;
  onWorker: (id: string) => void;
  players: TournamentPlayer[];
  disabled: boolean;
}) {
  const { t } = useI18n();
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const [workers, setWorkers] = useState<TournamentExecutor[] | null>(null);
  const [error, setError] = useState('');
  const [invalidField, setInvalidField] = useState('');
  const invalidTarget = useRef<HTMLInputElement | HTMLSelectElement | null>(null);
  const deviceInput = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    if (!expanded) return;
    let current = true;
    setError('');
    void api<TournamentExecutor[]>('/tournaments/executors?include_devices=true')
      .then((result) => {
        if (current) setWorkers(result);
      })
      .catch((failure) => {
        if (current) setError(errorMessage(failure));
      });
    return () => {
      current = false;
    };
  }, [expanded]);
  useLayoutEffect(() => {
    if (expanded && invalidTarget.current) {
      invalidTarget.current.focus();
      invalidTarget.current = null;
    }
  }, [expanded]);

  const executor = workers?.find((worker) => worker.id === workerId);
  const capabilities = executor?.capabilities;
  const devices = devicesFor(value.inference_backend, capabilities);
  const device = value.inference_device;
  const neural = players.some(({ config }) => !!config.model_id);
  const supported = devices.some((item) => item.id === device);
  const hasAccelerator = devices.some((item) => item.id.startsWith('GPU'));
  const autoDevice = value.inference_backend === 'openvino' ? hasAccelerator : devices.length > 0;
  const alias =
    (device === 'auto' && autoDevice) ||
    (device === 'cuda' && devices.some((item) => item.id.startsWith('cuda:'))) ||
    (device === 'GPU' && hasAccelerator);
  const deviceError =
    workers &&
    ((workerId && (!executor || executor.status === 'offline')) || (neural && !supported && !alias))
      ? 'Choose an available inference device or executor.'
      : '';
  useLayoutEffect(() => {
    deviceInput.current?.setCustomValidity(deviceError ? t(deviceError) : '');
  }, [deviceError, t]);
  const automatic =
    value.inference_backend === 'openvino' ? 'GPU' : (capabilities?.default_device ?? 'cpu');
  const resolved = device === 'auto' ? automatic : device;
  const accelerator = /^(cuda|GPU)/.test(resolved);
  const suspendable =
    neural &&
    players.every(
      ({ config }) =>
        config.model_id &&
        ['mcts', 'neural'].includes(String(config.algorithm)) &&
        ['mcts', 'none'].includes(String(config.search_wrapper ?? 'mcts')),
    );
  const serial =
    value.mode === 'sequential' ||
    value.concurrent_games === 1 ||
    (neural && value.mode === 'auto' && !accelerator) ||
    (!neural && Math.min(value.cpu_threads, value.search_workers) < 2);
  const actorSearch = suspendable && value.mode === 'batched' && value.search_workers > 0;
  const strategy = serial
    ? 'sequential'
    : !suspendable
      ? 'parallel_games'
      : actorSearch && resolved === 'cpu'
        ? 'cpu_actors'
        : actorSearch && value.cpu_threads > 1
          ? 'shared_inference_actors'
          : 'cooperative';

  const fieldError = (field: string) =>
    invalidField === field
      ? {
          'aria-invalid': true as const,
          'aria-describedby': `${id}-validation`,
          className: 'field-invalid',
        }
      : {};
  const numericError = Object.entries(executionNumbers).find(
    ([key]) => `${id}-${key}` === invalidField,
  );
  return (
    <>
      <button
        type="button"
        className="text-button advanced-toggle"
        aria-expanded={expanded}
        aria-controls={`${id}-panel`}
        onClick={() => setExpanded(!expanded)}
      >
        {t('Advanced execution settings')}
      </button>
      <fieldset
        id={`${id}-panel`}
        className="tournament-fields"
        hidden={!expanded}
        disabled={disabled}
        onInvalidCapture={(event) => {
          const field = event.target;
          if (!(field instanceof HTMLInputElement || field instanceof HTMLSelectElement)) return;
          if (!expanded) {
            event.preventDefault();
            if (invalidTarget.current) return;
            invalidTarget.current = field;
            setExpanded(true);
          }
          setInvalidField(field.id);
        }}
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
              {workers
                ?.filter((worker) => worker.id)
                .map((worker) => (
                  <option key={worker.id} value={worker.id} disabled={worker.status === 'offline'}>
                    {worker.name}
                    {worker.status === 'offline' && ` · ${t('Offline')}`}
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
                {...fieldError(`${id}-${key}`)}
                value={Number.isNaN(value[key]) ? '' : value[key]}
                onChange={(event) => {
                  if (event.target.validity.valid && invalidField === event.target.id)
                    setInvalidField('');
                  onChange({ ...value, [key]: event.target.valueAsNumber });
                }}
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
                  inference_device: devicesFor(backend, capabilities)[0]?.id ?? 'auto',
                });
              }}
            >
              <option value="pytorch">PyTorch</option>
              <option value="openvino" disabled={!devicesFor('openvino', capabilities).length}>
                OpenVINO
              </option>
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
              ref={deviceInput}
              {...fieldError(`${id}-device`)}
              value={value.inference_device}
              onChange={(event) => {
                setInvalidField('');
                onChange({ ...value, inference_device: event.target.value });
              }}
            >
              {autoDevice && <option value="auto">{t('Automatic device')}</option>}
              {devices.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.id.toUpperCase()}
                  {item.name !== item.id.toUpperCase() && ` · ${item.name}`}
                </option>
              ))}
              {!supported && (device !== 'auto' || !autoDevice) && (
                <option value={device} disabled={!!workers && !alias}>
                  {device.toUpperCase()}
                </option>
              )}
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
        {(numericError || deviceError) && (
          <p id={`${id}-validation`} role="alert" className="form-error">
            {numericError
              ? t('Enter a whole number from {min} to {max}.', {
                  min: numericError[1][1],
                  max: numericError[1][2],
                })
              : t(deviceError)}
          </p>
        )}
        {!deviceError && (
          <p className="subtle">
            {t('Expected execution · {strategy}', { strategy: t(executionStrategies[strategy]) })}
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
        {t(
          effective.strategy
            ? executionStrategies[effective.strategy]
            : executionModes[effective.mode],
        )}{' '}
        ·{' '}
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
