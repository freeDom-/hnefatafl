import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __resetServiceWorkerState,
  ANALYSIS_BUILD_ID,
  prepareAnalysisShell,
} from './serviceWorker';
import { analysisStoragePolicy } from './storage';

vi.mock('./storage', () => ({ analysisStoragePolicy: vi.fn() }));

afterEach(() => {
  __resetServiceWorkerState();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('analysis shell control', () => {
  it('registers the update without waiting for a previous build to release this page', async () => {
    vi.useFakeTimers();
    vi.mocked(analysisStoragePolicy).mockResolvedValue({ generation: 0, retired: false });
    const active = {
      scriptURL: 'http://localhost/analysis-sw.js?build=previous',
      postMessage: vi.fn(),
    };
    const waiting = {
      scriptURL: 'http://localhost/analysis-sw.js?build=' + ANALYSIS_BUILD_ID,
      postMessage: vi.fn(),
    };
    const registration = { active, waiting };
    const register = vi.fn().mockResolvedValue(registration);
    const serviceWorker = Object.assign(new EventTarget(), {
      controller: active,
      getRegistration: vi.fn().mockResolvedValue(registration),
      register,
      ready: Promise.resolve(registration),
    });
    vi.stubGlobal('isSecureContext', true);
    vi.stubGlobal('navigator', { serviceWorker, onLine: true });
    const result = vi.fn();
    void prepareAnalysisShell().then(result);
    await vi.advanceTimersByTimeAsync(0);
    expect(register).toHaveBeenCalledWith(
      '/analysis-sw.js?build=' + ANALYSIS_BUILD_ID,
      expect.objectContaining({ scope: '/' }),
    );
    expect(result).toHaveBeenCalledWith(false);
    expect(active.postMessage).not.toHaveBeenCalled();
    expect(waiting.postMessage).not.toHaveBeenCalled();
  });
});
