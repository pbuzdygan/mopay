import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Api, ApiError, type AuthenticatorSetup, type RecoveryMode } from '../../api';
import { useAppStore } from '../../store';
import { SidebarSession } from '../shell/SidebarSession';
import { Button, Callout, Dialog, Icon, Input, Select } from '../ui';
import { accountError, ConfirmIdentity, RecoveryCodes, SetupKey } from './AccountAccess';

const eventLabels: Record<string, string> = {
  ACCOUNT_RECOVERY_ISSUED: 'Account recovery code issued',
  ACCOUNT_RECOVERED: 'Account recovered',
  ACCOUNT_LEGACY_ASSIGNED: 'Previous ledger assigned',
  ACCOUNT_ACTIVATED: 'Account activated',
  ACCOUNT_CREATED: 'Account created',
  ACCOUNT_ACTIVATION_RENEWED: 'Activation code replaced',
  ACCOUNT_MFA_CHANGED: 'Authenticator replaced',
  ACCOUNT_PASSWORD_CHANGED: 'Password changed',
  ACCOUNT_BLOCK: 'Account blocked',
  ACCOUNT_UNBLOCK: 'Account unblocked',
  ACCOUNT_REVOKE: 'Sessions ended',
  ACCOUNT_DELETED: 'Account deleted',
};

export function publishAccountChange() {
  try {
    localStorage.setItem('mopay-account-changed', crypto.randomUUID());
  } catch {
    // The server also verifies the account context sent with each request.
  }
}

export function AccountSettings({ allowDeletion = true }: { allowDeletion?: boolean }) {
  const account = useAppStore(state => state.account);
  const [action, setAction] = useState<'confirm-mfa' | 'confirm-delete' | 'confirm-password' | 'password' | 'delete' | 'mfa' | null>(null);
  const [setup, setSetup] = useState<AuthenticatorSetup | null>(null);
  const [recovery, setRecovery] = useState<string[]>([]);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [forgotBrowsers, setForgotBrowsers] = useState(false);
  const [savedPassword, setSavedPassword] = useState(false);

  if (!account) return null;
  const login = account.login;

  function reset() {
    setAction(null);
    setSetup(null);
    setText('');
    setError('');
  }

  async function replaceAuthenticator() {
    setError('');
    try {
      setSetup(await Api.account.beginMfa());
      setAction('mfa');
    } catch (failure) {
      if (failure instanceof ApiError && failure.body?.error === 'REAUTH_REQUIRED') setAction('confirm-mfa');
      else setError(accountError(failure));
    }
  }

  async function verified() {
    if (action === 'confirm-password') {
      setAction('password');
      return;
    }
    if (action === 'confirm-delete') {
      setAction('delete');
      return;
    }
    try {
      setSetup(await Api.account.beginMfa());
      setAction('mfa');
    } catch (failure) {
      setError(accountError(failure));
    }
  }

  async function forgetBrowsers() {
    setBusy(true);
    setError('');
    setForgotBrowsers(false);
    try {
      await Api.account.forgetTrustedBrowsers();
      setForgotBrowsers(true);
    } catch (failure) {
      setError(accountError(failure));
    } finally {
      setBusy(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (action === 'delete') {
        await Api.account.remove(text);
        publishAccountChange();
        window.location.reload();
      } else if (action === 'password') {
        await Api.account.changePassword(text);
        publishAccountChange();
        setSavedPassword(true);
        reset();
      } else if (setup) {
        const response = await Api.account.changeMfa(setup.challenge, text.trim());
        publishAccountChange();
        setRecovery(response.recoveryCodes);
        reset();
      }
    } catch (failure) {
      setError(accountError(failure));
    } finally {
      setBusy(false);
    }
  }

  return <div className="account-form">
    {!action && error && <Callout tone="danger" role="alert">{error}</Callout>}
    {forgotBrowsers && <Callout tone="success" role="status">Trusted browsers forgotten. Your next sign-in requires MFA.</Callout>}
    {savedPassword && <Callout tone="success" role="status">Password changed. Your other sessions have ended.</Callout>}
    {recovery.length ? <RecoveryCodes codes={recovery} onDone={() => setRecovery([])} /> : !action ? (
      <div className="account-actions">
        <Button icon="key" onClick={() => { setSavedPassword(false); setAction('confirm-password'); }}>Change password</Button>
        <Button icon="shield" onClick={() => void replaceAuthenticator()}>Replace authenticator</Button>
        {allowDeletion && <Button icon="shield" disabled={busy} onClick={forgetBrowsers}>Forget trusted browsers</Button>}
        {allowDeletion && <Button icon="trash" variant="danger" onClick={() => setAction('confirm-delete')}>Delete account</Button>}
      </div>
    ) : <>
      {(action === 'confirm-mfa' || action === 'confirm-delete' || action === 'confirm-password') && <ConfirmIdentity onVerified={verified} />}
      {(action === 'mfa' || action === 'delete' || action === 'password') && <form className="account-form" onSubmit={submit}>
        {action === 'delete' ? <>
          <Callout tone="danger">This deletes your active account and financial data. You can export the data first. Existing backups follow the server operator’s retention policy.</Callout>
          <Input label={`Type ${login} to confirm`} value={text} onChange={event => setText(event.target.value)} required />
        </> : action === 'password' ? (
          <Input label="New password" type="password" autoComplete="new-password" minLength={15} maxLength={256}
            required value={text} onChange={event => setText(event.target.value)} />
        ) : <>
          {setup && <SetupKey secret={setup.secret} qrCode={setup.qrCode} />}
          <Input label="New authenticator code" autoComplete="one-time-code" inputMode="numeric"
            maxLength={6} required value={text} onChange={event => setText(event.target.value)} />
        </>}
        <Button type="submit" icon={action === 'delete' ? 'trash' : 'shield'}
          variant={action === 'delete' ? 'danger' : 'primary'} loading={busy}
          disabled={action === 'delete' ? text !== login : action === 'password' ? text.length < 15 : !/^\d{6}$/.test(text)}>
          {action === 'delete' ? 'Permanently delete account' : action === 'password' ? 'Save password' : 'Save authenticator'}
        </Button>
      </form>}
      {error && <Callout tone="danger" role="alert">{error}</Callout>}
      <Button variant="ghost" icon="x" disabled={busy} onClick={reset}>Cancel</Button>
    </>}
  </div>;
}

export function AccountAdministration() {
  const query = useQuery({ queryKey: ['account-users'], queryFn: Api.account.users });
  const qc = useQueryClient();
  const [login, setLogin] = useState('');
  const [activation, setActivation] = useState<{ login: string; activationCode: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const [section, setSection] = useState('User management');
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; login: string } | null>(null);
  const [deletedLogin, setDeletedLogin] = useState('');
  const [recoveryTarget, setRecoveryTarget] = useState<{ id: string; login: string } | null>(null);
  const [recoveryMode, setRecoveryMode] = useState<Exclude<RecoveryMode, 'full'>>('mfa');
  const [issuedRecovery, setIssuedRecovery] = useState<{ login: string; code: string; expiresAt: number; mode: RecoveryMode } | null>(null);
  const [legacyTarget, setLegacyTarget] = useState<{ id: string; login: string } | null>(null);
  const [legacyAssigned, setLegacyAssigned] = useState('');

  async function update(operation: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError('');
    setActivation(null);
    setIssuedRecovery(null);
    try {
      await operation();
      await qc.invalidateQueries({ queryKey: ['account-users'] });
    } catch (failure) {
      setError(accountError(failure));
    } finally {
      setBusy(false);
    }
  }

  async function logout() {
    try {
      await Api.account.logout();
      publishAccountChange();
      window.location.reload();
    } catch (failure) {
      setError(accountError(failure));
    }
  }

  return <div className="app-shell admin-shell">
    <aside className="sidebar admin-sidebar" aria-label="Administrator sidebar">
      <div className="sidebar-brand">
        <img src="/icon-128x128.png" alt="" className="sidebar-brand-mark" />
        <span>MOPAY</span>
      </div>
      <div className="sidebar-foot">
        <button type="button" className="sidebar-item" aria-current="page" onClick={() => setSection('Account')}>
          <Icon name="settings" /><span>Settings</span>
        </button>
        <SidebarSession onSignOut={logout} />
      </div>
    </aside>
    <main className="app-main admin-main">
      <h1 className="admin-title">Settings</h1>
      {error && !deleteTarget && !recoveryTarget && <Callout tone="danger" role="alert">{error}</Callout>}
      <div className="prefs">
        <div className="prefs-layout">
          <nav className="prefs-nav" aria-label="Administrator settings">
            {['Account', 'User management', 'Activity'].map(label => (
              <button type="button" key={label} aria-current={section === label ? 'true' : undefined}
                onClick={() => {
                  setError('');
                  setDeleteTarget(null);
                  setRecoveryTarget(null);
                  setIssuedRecovery(null);
                  setLegacyTarget(null);
                  setSection(label);
                }}>{label}</button>
            ))}
          </nav>
          <div className="prefs-sections admin-sections">
            {section === 'User management' && <>
            <section className="account-card" aria-labelledby="create-user">
              <h2 id="create-user">User accounts</h2>
              <form className="account-form" onSubmit={event => {
                event.preventDefault();
                void update(async () => { setActivation(await Api.account.create(login)); setLogin(''); });
              }}>
                <Input label="New user login" hint="Use 3 to 64 letters, digits, dots, underscores or hyphens."
                  value={login} required minLength={3} maxLength={64} onChange={event => setLogin(event.target.value)} />
                <Button type="submit" variant="primary" icon="user-plus" loading={busy}>Create account</Button>
              </form>
              {activation && <Callout tone="success" title={`Activation for ${activation.login}`}>
                <p>Give this one-time code to the user over a private channel. It expires in 24 hours.</p>
                <p><code>{activation.activationCode}</code></p>
                <Button variant="ghost" icon="x" onClick={() => setActivation(null)}>Hide code</Button>
              </Callout>}
              {query.isError && <Callout tone="danger" role="alert">{accountError(query.error)}</Callout>}
            </section>
            <section className="account-card" aria-labelledby="managed-accounts">
              <div className="account-admin-header">
                <h2 id="managed-accounts">Manage access</h2>
                <Button icon="refresh" loading={query.isRefetching} onClick={() => void query.refetch()}>Refresh</Button>
              </div>
              {query.data?.legacyAvailable && <p>Assign the previous ledger once to a user with no financial data.</p>}
              {legacyAssigned && <Callout tone="success" role="status">Previous ledger assigned to {legacyAssigned}.</Callout>}
              {deletedLogin && <Callout tone="success" role="status">Deleted {deletedLogin}.</Callout>}
              {legacyTarget && <div className="account-form">
                <Callout tone="warning">Assign the previous ledger to <strong>{legacyTarget.login}</strong>? This can be done once.</Callout>
                <ConfirmIdentity onVerified={() => void update(async () => {
                  await Api.account.claimLegacy(legacyTarget.id);
                  setLegacyAssigned(legacyTarget.login);
                  setLegacyTarget(null);
                })} />
                <Button icon="x" disabled={busy} onClick={() => setLegacyTarget(null)}>Cancel</Button>
              </div>}
              {query.isPending && <p role="status">Loading accounts…</p>}
              {query.data?.users.length === 0 && <p>No user accounts yet.</p>}
              {query.data?.users.map(user => (
                <div className="account-list-row" key={user.id}>
                  <div className="account-user-summary">
                    <div><strong>{user.login}</strong> <span>{user.status}</span></div>
                    <p>Last sign-in {user.lastLoginAt != null
                      ? <time dateTime={new Date(user.lastLoginAt).toISOString()}>{new Date(user.lastLoginAt).toLocaleString()}</time>
                      : 'not recorded'}</p>
                  </div>
                  <div className="account-actions">
                    <Button icon="trash" variant="danger" disabled={busy || Boolean(legacyTarget || deleteTarget)}
                      onClick={() => { setError(''); setDeletedLogin(''); setDeleteTarget(user); }}>Delete user</Button>
                    {query.data?.legacyAvailable && ['pending', 'active'].includes(user.status) &&
                      <Button icon="folder" disabled={busy || Boolean(legacyTarget || deleteTarget)} onClick={() => {
                        setError('');
                        setLegacyTarget(user);
                      }}>Assign previous ledger</Button>}
                    {user.status === 'pending' && <Button icon="key" disabled={busy}
                      onClick={() => void update(async () => setActivation(await Api.account.renew(user.id)))}>New activation code</Button>}
                    {user.status === 'active' && <Button icon="key" disabled={busy || Boolean(legacyTarget || deleteTarget)}
                      onClick={() => {
                        setError('');
                        setIssuedRecovery(null);
                        setRecoveryMode('mfa');
                        setRecoveryTarget(user);
                      }}>Recover account</Button>}
                    {user.status === 'active' && <Button icon="logout" disabled={busy}
                      onClick={() => void update(() => Api.account.access(user.id, 'revoke'))}>End sessions</Button>}
                    {(user.status === 'active' || user.status === 'blocked') && <Button icon={user.status === 'active' ? 'lock' : 'check'}
                      disabled={busy} onClick={() => void update(() => Api.account.access(user.id, user.status === 'active' ? 'block' : 'unblock'))}>
                      {user.status === 'active' ? 'Block' : 'Unblock'}
                    </Button>}
                  </div>
                </div>
              ))}
            </section>
            </>}
            {section === 'Activity' && <section className="account-card" aria-labelledby="account-activity">
              <h2 id="account-activity"><Icon name="list" />Recent account activity</h2>
              {query.data?.events.length === 0 && <p>No account activity yet.</p>}
              {query.data?.events.map(event => (
                <div className="account-list-row" key={event.id}>
                  <span>{eventLabels[event.event] ?? event.event}{event.login ? ` · ${event.login}` : ''}</span>
                  <time dateTime={new Date(event.recordedAt).toISOString()}>{new Date(event.recordedAt).toLocaleString()}</time>
                </div>
              ))}
            </section>
            }
            {section === 'Account' && <section className="prefs-section" aria-labelledby="admin-security">
              <h2 id="admin-security">Account</h2>
              <div className="prefs-row is-stack"><AccountSettings allowDeletion={false} /></div>
            </section>}
          </div>
        </div>
      </div>
      <Dialog open={Boolean(deleteTarget)} title={`Delete ${deleteTarget?.login ?? 'user'}?`}
        icon={<Icon name="trash" />} dismissible={!busy} onClose={() => setDeleteTarget(null)}>
        {deleteTarget && <div className="account-form">
          <Callout tone="danger">
            The account and its financial data will be permanently deleted. Confirm with your own password and authenticator code.
          </Callout>
          {error && <Callout tone="danger" role="alert">{error}</Callout>}
          <ConfirmIdentity key={deleteTarget.id} deleteAccountId={deleteTarget.id} onVerified={() => void update(async () => {
            await Api.account.deleteUser(deleteTarget.id);
            setDeletedLogin(deleteTarget.login);
            setDeleteTarget(null);
          })} />
          <Button icon="x" disabled={busy} onClick={() => setDeleteTarget(null)}>Cancel</Button>
        </div>}
      </Dialog>
      <Dialog open={Boolean(recoveryTarget)} title={`Recover ${recoveryTarget?.login ?? 'account'}`}
        icon={<Icon name="key" />} dismissible={!busy} onClose={() => {
          setRecoveryTarget(null);
          setIssuedRecovery(null);
        }}>
        {issuedRecovery ? <div className="account-form">
          <Callout tone="success" title={`Recovery for ${issuedRecovery.login}`}>
            <p>Share this one-time code privately after verifying the user’s identity.</p>
            <p>Mode: {issuedRecovery.mode === 'mfa' ? 'Authenticator' : 'Password'}. Expires at {new Date(issuedRecovery.expiresAt).toLocaleTimeString()}.</p>
            <p><code>{issuedRecovery.code}</code></p>
          </Callout>
          <Button icon="x" onClick={() => { setIssuedRecovery(null); setRecoveryTarget(null); }}>Hide code</Button>
        </div> : recoveryTarget && <div className="account-form">
          <Select label="Recover" value={recoveryMode}
            onChange={event => setRecoveryMode(event.target.value === 'password' ? 'password' : 'mfa')}>
            <option value="mfa">Authenticator</option>
            <option value="password">Password</option>
          </Select>
          <Callout tone="info">
            {recoveryMode === 'mfa' ? 'The user still needs their current password.' : 'The user still needs their current authenticator.'}
          </Callout>
          {error && <Callout tone="danger" role="alert">{error}</Callout>}
          <ConfirmIdentity key={`${recoveryTarget.id}:${recoveryMode}`} totpOnly
            onVerified={() => void update(async () => {
              setIssuedRecovery(await Api.account.issueRecovery(recoveryTarget.id, recoveryMode));
            })} />
          <Button icon="x" disabled={busy} onClick={() => setRecoveryTarget(null)}>Cancel</Button>
        </div>}
      </Dialog>
    </main>
  </div>;
}
