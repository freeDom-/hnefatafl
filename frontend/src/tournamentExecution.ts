import type { TournamentExecution } from './tournamentTypes';

export const defaultTournamentExecution: TournamentExecution = {
  mode: 'auto',
  concurrent_games: 8,
  inference_batch_size: 16,
  cpu_threads: 2,
  search_workers: 2,
  inference_backend: 'pytorch',
  inference_device: 'cpu',
  inference_cache_mode: 'off',
};

export const executionNumbers = {
  concurrent_games: [
    'Concurrent games',
    1,
    64,
    'Limits how many games are in progress together. Each game keeps its own board and search tree. Higher values use more memory.',
  ],
  inference_batch_size: [
    'Maximum inference batch size',
    1,
    64,
    'Limits the positions in one neural-network forward pass. Only compatible positions are grouped, so batches may be smaller. Larger batches use more device memory.',
  ],
  cpu_threads: [
    'CPU thread limit',
    1,
    64,
    'Shares this CPU budget between inference threads and CPU search processes. The executor also respects its available CPUs.',
  ],
  search_workers: [
    'CPU search process limit',
    0,
    32,
    'Caps the processes used for classical and compatible neural searches. Set 0 for in-process search. CPU inference may keep a model copy per process.',
  ],
} as const;

export const executionModes = {
  auto: 'Automatic',
  sequential: 'Sequential',
  batched: 'Batched',
} as const;

export const executionStrategies = {
  sequential: 'Sequential',
  cooperative: 'In-process batching',
  parallel_games: 'Parallel game searches',
  cpu_actors: 'Search processes with local CPU inference',
  shared_inference_actors: 'Search processes with shared inference',
} as const;

export const fixedTimeNote =
  'Concurrent searches share resources. Use sequential execution to compare fixed-time searches under isolated conditions.';

export function parseTournamentExecution(value: unknown, errors: string[]): TournamentExecution {
  const parsed = { ...defaultTournamentExecution };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    errors.push('execution');
    return parsed;
  }
  for (const [key, setting] of Object.entries(value)) {
    if (Object.hasOwn(executionNumbers, key)) {
      const number = key as keyof typeof executionNumbers;
      const [, minimum, maximum] = executionNumbers[number];
      if (
        typeof setting === 'number' &&
        Number.isInteger(setting) &&
        setting >= minimum &&
        setting <= maximum
      ) {
        parsed[number] = setting;
        continue;
      }
    } else if (
      key === 'mode' &&
      typeof setting === 'string' &&
      Object.hasOwn(executionModes, setting)
    ) {
      parsed.mode = setting as TournamentExecution['mode'];
      continue;
    } else if (key === 'inference_backend' && (setting === 'pytorch' || setting === 'openvino')) {
      parsed.inference_backend = setting;
      continue;
    } else if (key === 'inference_cache_mode' && (setting === 'off' || setting === 'exact')) {
      parsed.inference_cache_mode = setting;
      continue;
    } else if (key === 'inference_device' && typeof setting === 'string') {
      parsed.inference_device = setting;
      continue;
    }
    errors.push(`execution.${key}`);
  }
  const devices =
    parsed.inference_backend === 'openvino'
      ? /^(auto|CPU|GPU(\.\d{1,3})?)$/
      : /^(auto|cpu|mps|cuda(:\d{1,3})?)$/;
  if (!devices.test(parsed.inference_device)) errors.push('execution.inference_device');
  return parsed;
}
