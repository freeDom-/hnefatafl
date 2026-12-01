import { useEffect, useState } from 'react';
import AuthenticatedArena from './AuthenticatedArena';
import OfflineRecovery from './OfflineRecovery';
import { t } from './i18n';
import type { RecoverySession } from './browserAnalysis/recovery';

/**
 * Deferred offline entry: restore one verified session or fall back to the
 * ordinary login screen. It is loaded only when the browser starts offline.
 */
export default function OfflineRecoveryEntry() {
  const [session, setSession] = useState<RecoverySession | null | undefined>(undefined);

  useEffect(() => {
    let alive = true;
    let forced = new URLSearchParams(location.search).has('offline');
    try {
      forced = forced || sessionStorage.getItem('hnefatafl-origin-unreachable') === '1';
    } catch {
      // Query fallback remains.
    }
    void import('./browserAnalysis/recovery')
      .then((module) => module.loadOfflineRecovery(forced ? { online: false } : {}))
      .then((restored) => {
        if (alive) setSession(restored);
      })
      .catch(() => {
        if (alive) setSession(null);
      });
    return () => {
      alive = false;
    };
  }, []);

  if (session === undefined) {
    return (
      <main className="auth-screen" role="status">
        {t('Loading…')}
      </main>
    );
  }
  if (session) return <OfflineRecovery session={session} />;
  return <AuthenticatedArena />;
}
