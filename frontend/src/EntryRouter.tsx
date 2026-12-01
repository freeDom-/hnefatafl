import { Component, useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { t } from './i18n';

// Keep imports in separate expressions. Vite's production preload transform
// attaches the last branch's dependencies to a conditional import expression,
// leaving the public entry without its CSS (the dev server does not preload).
const loadPublicEntry = () => import('./PublicArena');
const loadAuthenticatedEntry = () => import('./AuthenticatedArena');
const loadRecoveryEntry = () => import('./OfflineRecoveryEntry');

function LoadFailure() {
  return (
    <main className="auth-screen" role="alert">
      <h1>{t('This page could not be loaded.')}</h1>
      <p>{t('Retry to load the latest files.')}</p>
      <button className="button primary" onClick={() => location.reload()}>
        {t('Retry')}
      </button>
    </main>
  );
}
class EntryError extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? <LoadFailure /> : this.props.children;
  }
}

/** Public entry mounts no Auth provider, account reads or protected App graph. */
export default function EntryRouter() {
  const [publicRoute, setPublicRoute] = useState(() => /^\/watch(?:\/|$)/.test(location.pathname));
  const [loaded, setLoaded] = useState<{ publicRoute: boolean; component: ComponentType } | null>(
    null,
  );
  const [failed, setFailed] = useState<boolean | null>(null);
  useEffect(() => {
    const changed = () => setPublicRoute(/^\/watch(?:\/|$)/.test(location.pathname));
    window.addEventListener('popstate', changed);
    return () => window.removeEventListener('popstate', changed);
  }, []);
  useEffect(() => {
    let alive = true;
    setFailed(null);
    // Resolve the entry without a Suspense fallback's timed reveal. Frozen
    // advisor/debounce clocks must not prevent session/App initialization.
    // A complete offline browser restart enters the narrowly scoped recovery
    // entry, which restores one verified session or falls back to login.
    const offline = !publicRoute && (!navigator.onLine || location.search.includes('offline'));
    const module = offline
      ? loadRecoveryEntry()
      : publicRoute
        ? loadPublicEntry()
        : loadAuthenticatedEntry();
    void module
      .then((value) => {
        if (alive) setLoaded({ publicRoute, component: value.default });
      })
      .catch(() => {
        if (alive) setFailed(publicRoute);
      });
    return () => {
      alive = false;
    };
  }, [publicRoute]);
  const Entry = loaded?.publicRoute === publicRoute ? loaded.component : null;
  return (
    <EntryError key={publicRoute ? 'public' : 'account'}>
      {failed === publicRoute ? (
        <LoadFailure />
      ) : Entry ? (
        <Entry />
      ) : (
        <main className="auth-screen" role="status">
          {t('Loading…')}
        </main>
      )}
    </EntryError>
  );
}
