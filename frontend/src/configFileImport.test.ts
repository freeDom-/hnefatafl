import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigImportError, MAX_CONFIG_BYTES, readImportedConfig } from './trainingConfigImport';
import {
  TournamentConfigImportError,
  MAX_TOURNAMENT_CONFIG_BYTES,
  readImportedTournamentConfig,
} from './tournamentConfigImport';
import { trainingConfig } from './trainingPresets';

afterEach(() => vi.restoreAllMocks());

const base = trainingConfig('tablut', 'recommended');
describe.each([
  {
    kind: 'training',
    limit: MAX_CONFIG_BYTES,
    ErrorType: ConfigImportError,
    read: (file: File) => readImportedConfig(file, base, { mode: 'create' }),
    config: { ...base, iterations: 7 },
    expected: { config: { iterations: 7 } },
  },
  {
    kind: 'tournament',
    limit: MAX_TOURNAMENT_CONFIG_BYTES,
    ErrorType: TournamentConfigImportError,
    read: (file: File) => readImportedTournamentConfig(file, [], []),
    config: {
      rulesets: ['brandubh'],
      players: [{ config: { algorithm: 'baseline' } }, { config: { algorithm: 'mcts' } }],
      games: 4,
      max_plies: 150,
      seed: 42,
    },
    expected: { config: { games: 4 } },
  },
])('$kind configuration files', ({ limit, ErrorType, read, config, expected }) => {
  const unreadable = 'The configuration file could not be read.';
  async function rejects(file: File, message: string) {
    const result = read(file);
    await expect(result).rejects.toBeInstanceOf(ErrorType);
    await expect(result).rejects.toHaveProperty('message', message);
  }
  function fallback(text: string) {
    return Object.defineProperty(new File([text], 'config.json'), 'text', { value: undefined });
  }
  it.each(['text', 'reader'])('accepts exactly 1 MiB via %s', async (method) => {
    expect(limit).toBe(1024 * 1024);
    const contents = JSON.stringify(config).padEnd(limit);
    const text = vi.fn().mockResolvedValue(contents);
    const file =
      method === 'text'
        ? Object.assign(new File([contents], 'config.json'), { text })
        : fallback(contents);
    const reader = vi.spyOn(FileReader.prototype, 'readAsText');
    await expect(read(file)).resolves.toMatchObject(expected);
    expect(text).toHaveBeenCalledTimes(method === 'text' ? 1 : 0);
    expect(reader).toHaveBeenCalledTimes(method === 'reader' ? 1 : 0);
  });
  it('rejects one byte over the limit before either read path', async () => {
    const text = vi.fn();
    const reader = vi.spyOn(FileReader.prototype, 'readAsText');
    const contents = ' '.repeat(limit + 1);
    const message = 'The configuration file is too large.';
    await rejects(Object.assign(new File([contents], 'config.json'), { text }), message);
    await rejects(fallback(contents), message);
    expect(text).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();
  });
  it('maps rejected text reads and malformed JSON separately', async () => {
    await rejects(
      Object.assign(new File([], 'config.json'), {
        text: vi.fn().mockRejectedValue(new Error('offline')),
      }),
      unreadable,
    );
    await rejects(fallback('{'), 'The configuration is not valid JSON.');
  });
  it.each(['error', 'abort'])('settles FileReader %s', async (event) => {
    vi.spyOn(FileReader.prototype, 'readAsText').mockImplementation(function (this: FileReader) {
      this.dispatchEvent(new ProgressEvent(event));
    });
    await rejects(fallback(''), unreadable);
  });
});
