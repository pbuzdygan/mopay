import { lazy, Suspense, useEffect, useState } from "react";
import { useQueryClient } from '@tanstack/react-query';
import { useAppStore } from "./store";
import { Api, ApiError } from "./api";
import { AccountAccess } from "./components/account/AccountAccess";
import { AccountAdministration, publishAccountChange } from "./components/account/AccountSettings";
import { type AccountSession } from "./store";

// komponenty
import { MobileTopBar } from "./components/mobile/MobileTopBar";
import { MobileTabBar } from "./components/mobile/MobileTabBar";
import { useNarrow } from "./components/shell/useNarrow";
import { Sidebar } from "./components/shell/Sidebar";
import { PageHeader } from "./components/shell/PageHeader";
import { useShellEffects } from "./components/shell/useShell";
import { TableView } from "./components/TableView";
import { OverviewView } from "./components/OverviewView";
import { SettingsView } from "./components/settings/SettingsView";
import { SavingsView } from "./components/SavingsView";
import { PinGuard } from "./components/PinGuard";
import { InitiateYearModal } from "./components/modals/InitiateYearModal";
import { AddEntryModal } from "./components/modals/AddEntryModal";
import { AddGroupModal } from "./components/modals/AddGroupModal";
import { ExportModal } from "./components/modals/ExportModal";
import { ImportModal } from "./components/modals/ImportModal";
import { SavingsGoalModal } from "./components/modals/SavingsGoalModal";
import { EncryptionMigrationModal } from "./components/modals/EncryptionMigrationModal";
import { EncryptionKeyMismatchModal } from "./components/modals/EncryptionKeyMismatchModal";
import AddToHomeScreen from "./components/AddToHomeScreen";
import { ReleaseStatusProvider } from "./components/ReleaseStatusProvider";
import { Button, Callout } from "./components/ui";

// style globalne
import "./styles/global.css";

const SubscriptionsView = lazy(() => import('./components/subscriptions/SubscriptionsView'));

export default function App() {
  const theme = useAppStore((s) => s.theme);
  const viewMode = useAppStore((s) => s.viewMode);
  const tab = useAppStore((s) => s.tab);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const themeMode = useAppStore((s) => s.themeMode);
  const narrow = useNarrow();
  const demo = useAppStore((s) => s.demo);
  const account = useAppStore((s) => s.account);
  const lockError = useAppStore((s) => s.lockError);
  const pinSession = useAppStore((s) => s.pinSession);
  const financialReady = useAppStore((s) => s.financialReady);
  const qc = useQueryClient();
  const [runtimeError, setRuntimeError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [slowStart, setSlowStart] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setRuntimeError(false);
    setSlowStart(false);
    const loadingTimer = window.setTimeout(() => setSlowStart(true), 350);
    qc.clear();
    Api.meta().then(async meta => {
      if (cancelled) return;
      if (typeof meta.demo !== 'boolean' || (meta.demo && meta.demoPin !== '1234')) {
        throw new Error('Invalid application mode metadata');
      }
      const store = useAppStore.getState();
      // Resolve the cached session before choosing between the PIN and the app.
      if (meta.demo && sessionStorage.getItem('pin-ok') === '1' && sessionStorage.getItem('pin-token')) {
        try {
          const years = await Api.years.list();
          if (cancelled) return;
          if (!Array.isArray(years?.years)) throw new Error('Invalid working years');
          qc.setQueryData(['years'], years);
          store.setPinSession(true);
          store.setFinancialReady();
        } catch {
          if (cancelled) return;
          sessionStorage.removeItem('pin-ok');
          sessionStorage.removeItem('pin-token');
          store.setPinSession(false);
        }
      }
      if (!meta.demo) {
        sessionStorage.removeItem('pin-ok');
        sessionStorage.removeItem('pin-token');
        try {
          const restored = await Api.account.session();
          if (cancelled) return;
          store.setAccount(restored);
        } catch (error) {
          if (cancelled) return;
          if (!(error instanceof ApiError) || ![401, 503].includes(error.status)) throw error;
          store.setAccount(null);
        }
      }
      store.setAppVersion(meta.version ?? null);
      store.setReleaseChannel(meta.channel ?? 'main');
      store.setRuntimeMode(meta.demo, meta.demo ? meta.demoPin : null);
    }).catch(() => { if (!cancelled) setRuntimeError(true); })
      .finally(() => window.clearTimeout(loadingTimer));
    return () => {
      cancelled = true;
      window.clearTimeout(loadingTimer);
    };
  }, [attempt, qc]);
  const setMigrationNotice = useAppStore((s) => s.setMigrationNotice);
  const setKeyMismatch = useAppStore((s) => s.setKeyMismatch);

  useShellEffects();

  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key === 'mopay-account-changed' && useAppStore.getState().demo === false) window.location.reload();
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, []);

  useEffect(() => {
    if (demo === false && !account) qc.clear();
  }, [demo, account, qc]);

  function signedIn(session: AccountSession) {
    qc.clear();
    useAppStore.getState().setAccount({ id: session.id, login: session.login, role: session.role });
    publishAccountChange();
  }

  // THEME TRANSITION
  useEffect(() => {
    const root = document.documentElement;

    root.classList.add("theme-changing");
    root.setAttribute("data-theme", theme);

    const tm = setTimeout(() => {
      root.classList.remove("theme-changing");
    }, 350);

    return () => clearTimeout(tm);
  }, [theme]);

  // Theme "System" (D6) follows the operating system while the app is open.
  useEffect(() => {
    if (themeMode !== 'system') return;
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const sync = () => useAppStore.getState().syncSystemTheme();
    sync();
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, [themeMode]);

  useEffect(() => {
    document.documentElement.setAttribute('data-view', viewMode);
  }, [viewMode]);

  useEffect(() => {
    if (demo === null || !pinSession) return;
    (async () => {
      try {
        const status = await Api.encryption.status();
        if (useAppStore.getState().account?.id !== account?.id || !useAppStore.getState().pinSession) return;
        setKeyMismatch(Boolean(status?.keyMismatch));
        if (status?.keyMismatch) {
          setMigrationNotice(false);
          return;
        }
        if (demo === false && status?.encryptionEnabled && status?.showNotice) {
          setMigrationNotice(true);
        }
      } catch {
        // ignore errors – app can still function
      }
    })();
  }, [demo, account?.id, pinSession, setMigrationNotice, setKeyMismatch]);

  if (demo === null) return !runtimeError && !slowStart ? null : <main className="ui-status-page">
    <div className="ui-status-card" role="status">
      {runtimeError ? <>
        <Callout tone="danger" title="Could not load application mode.">
          <p>Check that the Mopay server is reachable, then try again.</p>
        </Callout>
        <Button icon="refresh" onClick={() => setAttempt(value => value + 1)}>Retry</Button>
      </> : <p className="ui-status-text">Loading Mopay…</p>}
    </div>
  </main>;

  if (!demo && !account) return <AccountAccess onSignedIn={signedIn} />;
  if (account?.role === 'admin') return <AccountAdministration />;

  const demoBanner = demo && (
    <div className="demo-banner" role="status"><strong>Demo mode</strong><span>Sample data — read only</span></div>
  );

  // Desktop (>=960px): sidebar + page header. Below that the mobile layout
  // (plan Phase 8): top bar and bottom tab bar. Only one layout is rendered.
  return (
    <>
      <ReleaseStatusProvider />
      {demo && <PinGuard />}
      {pinSession && (
        <div className="app-shell">
          {!narrow && <Sidebar />}
          <div className="app-shell-main">
            {narrow && (
              <header className="app-mobile-header">
                {demoBanner}
                <MobileTopBar />
              </header>
            )}
            <main className="app-main">
              <div className="app-container">
                {lockError && <Callout tone="danger" role="alert">Could not end the session. Check your connection and try again.</Callout>}
                {!narrow && (
                  <div className="app-desktop-header">
                    {demoBanner}
                    <PageHeader />
                  </div>
                )}
                {financialReady && (settingsOpen
                  ? <SettingsView />
                  : tab === 'reports'
                  ? <OverviewView />
                  : tab === 'savings'
                  ? <SavingsView />
                  : tab === 'subscriptions'
                  ? <Suspense fallback={<p className="subscriptions-loading" role="status">Loading subscriptions…</p>}><SubscriptionsView /></Suspense>
                  : <TableView />)}
              </div>
            </main>
            {narrow && <MobileTabBar />}
          </div>
          {!demo && <><InitiateYearModal /><AddEntryModal /><AddGroupModal /></>}
          <ExportModal />
          {!demo && <ImportModal />}
          {!demo && <SavingsGoalModal />}
        </div>
      )}
      {!demo && <EncryptionMigrationModal />}
      <EncryptionKeyMismatchModal />
      <AddToHomeScreen />
    </>
  );
}
