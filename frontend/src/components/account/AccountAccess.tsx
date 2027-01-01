import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Api, ApiError, type RecoveryMode } from '../../api';
import { type AccountSession } from '../../store';
import { Button, Callout, Input, Select } from '../ui';

export function accountError(error: unknown) {
  if (error instanceof ApiError && error.status === 429 && error.retryAfterSeconds) {
    return `Too many attempts. Try again in ${error.retryAfterSeconds} seconds.`;
  }
  return error instanceof ApiError ? error.message : 'Something went wrong. Try again.';
}

export function SetupKey({ secret, qrCode }: { secret: string; qrCode: string }) {
  return (
    <div className="account-key">
      <p>Scan this QR code with your authenticator app.</p>
      <img src={qrCode} alt="MoPay authenticator setup QR code" width={216} height={216} />
      <details>
        <summary>Enter the setup key manually</summary>
        <p>Choose a time-based account and enter this key.</p>
        <code>{secret}</code>
      </details>
    </div>
  );
}

export function RecoveryCodes({ codes, onDone, busy }: { codes: string[]; onDone: () => void; busy?: boolean }) {
  return (
    <div className="account-form">
      <p>Save these one-time codes somewhere safe. You can use one to sign in if you lose access to your authenticator.</p>
      <ul className="account-recovery">
        {codes.map(code => <li key={code}><code>{code}</code></li>)}
      </ul>
      <Button variant="primary" icon="check" onClick={onDone} loading={busy}>I saved my codes</Button>
    </div>
  );
}

export function AccountAccess({ onSignedIn }: { onSignedIn: (account: AccountSession) => void }) {
  const [mode, setMode] = useState<'login' | 'activate' | 'recover'>('login');
  const [challenge, setChallenge] = useState<{ challenge: string; secret?: string; qrCode?: string; canTrustBrowser?: boolean } | null>(null);
  const [activation, setActivation] = useState<(AccountSession & { recoveryCodes: string[] }) | null>(null);
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [trustBrowser, setTrustBrowser] = useState(false);
  const [recoveryMode, setRecoveryMode] = useState<RecoveryMode>('mfa');
  const [activationCode, setActivationCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const canSignIn = location.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);

  function reset(next: typeof mode) {
    setMode(next);
    setChallenge(null);
    setTrustBrowser(false);
    setCode('');
    setPassword('');
    setActivationCode('');
    setError('');
  }

  async function openSession(account: AccountSession) {
    try {
      const session = await Api.account.session();
      if (session.id !== account.id) {
        reset('login');
        setError('The active browser account changed. Sign in again.');
        return;
      }
      onSignedIn(session);
    } catch (failure) {
      reset('login');
      setError(failure instanceof ApiError && failure.status === 401
        ? 'The browser did not keep your session. Allow cookies for this site and sign in again.'
        : accountError(failure));
    } finally {
      setActivation(null);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !canSignIn) return;
    setBusy(true);
    setError('');
    try {
      if (challenge && mode === 'activate') {
        setActivation(await Api.account.verifyActivation(challenge.challenge, code.trim()));
      } else if (challenge && mode === 'recover') {
        const recovered = await Api.account.verifyRecovery(challenge.challenge, code.trim());
        if (recovered.recoveryCodes.length) setActivation(recovered);
        else await openSession(recovered);
      } else if (challenge) {
        await openSession(await Api.account.verify(challenge.challenge, code.trim(), trustBrowser && /^\d{6}$/.test(code.trim())));
      } else if (mode === 'activate') {
        setChallenge(await Api.account.activate(login, activationCode.trim(), password));
      } else if (mode === 'recover') {
        setChallenge(await Api.account.recover(login, activationCode.trim(), recoveryMode, password));
      } else {
        const result = await Api.account.login(login, password);
        if ('challenge' in result) setChallenge(result);
        else await openSession(result);
      }
      setPassword('');
      setCode('');
      setActivationCode('');
    } catch (failure) {
      setError(accountError(failure));
      if (challenge) setCode('');
    } finally {
      setBusy(false);
    }
  }

  const isSignIn = !activation && !challenge && mode === 'login';
  const title = activation ? 'Recovery codes' : challenge
    ? (challenge.secret ? 'Set up your authenticator' : 'Verify your sign-in')
    : (mode === 'recover' ? 'Recover your account' : mode === 'activate' ? 'Activate your account' : 'Sign in to MoPay');

  return (
    <main className="account-page account-access-page">
      <section className="account-card account-access-card" aria-labelledby="account-access-title">
        {isSignIn && canSignIn && (
          <img className="account-brand" src="/mopay_banner_512x512.png" alt="" width={160} height={160} />
        )}
        <h1 id="account-access-title" className={isSignIn ? 'sr-only' : activation || mode === 'login' ? 'account-centered-title' : undefined}>{title}</h1>
        {!canSignIn ? <Callout tone="danger" role="alert">
          Open MoPay over HTTPS to sign in. On the server itself, you can also use localhost.
        </Callout> : activation ? (
          <RecoveryCodes codes={activation.recoveryCodes} busy={busy} onDone={() => {
            if (busy) return;
            setBusy(true);
            void openSession(activation).finally(() => setBusy(false));
          }} />
        ) : (
          <form className="account-form" onSubmit={submit}>
            {challenge ? <>
              {challenge.secret && challenge.qrCode && <SetupKey secret={challenge.secret} qrCode={challenge.qrCode} />}
              <Input key="account-factor" label={mode === 'login' ? 'Authenticator or recovery code' : 'Authenticator code'}
                autoFocus required autoComplete="one-time-code" inputMode={mode === 'login' ? 'text' : 'numeric'}
                value={code} maxLength={24} onChange={event => setCode(event.target.value)} />
              {challenge.canTrustBrowser && <label className="account-trust-option">
                <input type="checkbox" checked={trustBrowser} onChange={event => setTrustBrowser(event.target.checked)} />
                <span>Trust this browser for 7 days
                  <small>Use an authenticator code on a personal device.</small>
                </span>
              </label>}
            </> : <>
              <Input label="Login" autoComplete="username" required maxLength={64} value={login}
                autoCapitalize="none" spellCheck={false} onChange={event => setLogin(event.target.value)} />
              {mode === 'activate' && <Input label="Activation code" autoComplete="off" required maxLength={32}
                value={activationCode} onChange={event => setActivationCode(event.target.value)} />}
              {mode === 'recover' && <>
                <Select label="What are you recovering?" value={recoveryMode}
                  onChange={event => {
                    const value = event.target.value;
                    if (value === 'mfa' || value === 'password' || value === 'full') setRecoveryMode(value);
                    setPassword('');
                  }}>
                  <option value="mfa">Authenticator</option>
                  <option value="password">Password</option>
                  <option value="full">Password and authenticator</option>
                </Select>
                <Input label="One-time recovery code" autoComplete="off" required maxLength={32}
                  value={activationCode} onChange={event => setActivationCode(event.target.value)} />
              </>}
              <Input label={mode === 'activate' || (mode === 'recover' && recoveryMode !== 'mfa') ? 'Choose a password' : 'Password'} type="password"
                autoComplete={mode === 'activate' || (mode === 'recover' && recoveryMode !== 'mfa') ? 'new-password' : 'current-password'} required maxLength={256}
                hint={mode === 'activate' ? 'Use at least 15 characters.' : undefined}
                value={password} onChange={event => setPassword(event.target.value)} />
            </>}
            {error && <Callout tone="danger" role="alert">{error}</Callout>}
            <Button type="submit" variant="primary" loading={busy}>
              {challenge ? 'Verify and continue' : 'Continue'}
            </Button>
            <Button type="button" variant="ghost"
              disabled={busy} onClick={() => reset(isSignIn ? 'activate' : 'login')}>
              {isSignIn ? 'I have an activation code' : 'Back to sign-in'}
            </Button>
            {isSignIn && <Button type="button" variant="ghost" disabled={busy} onClick={() => reset('recover')}>
              I have an account recovery code
            </Button>}
          </form>
        )}
      </section>
    </main>
  );
}

export function IdentityFields({ password, code, setPassword, setCode, totpOnly }: {
  totpOnly?: boolean;
  password: string;
  code: string;
  setPassword: (value: string) => void;
  setCode: (value: string) => void;
}) {
  return <>
    <Input label="Password" type="password" autoComplete="current-password" required maxLength={256}
      value={password} onChange={event => setPassword(event.target.value)} />
    <Input label={totpOnly ? "Authenticator code" : "Authenticator or recovery code"} required autoComplete="one-time-code"
      inputMode={totpOnly ? "numeric" : undefined} pattern={totpOnly ? "[0-9]{6}" : undefined} maxLength={totpOnly ? 6 : 24}
      value={code} onChange={event => setCode(event.target.value)} />
  </>;
}

export function ConfirmIdentity({ onVerified, deleteAccountId, totpOnly }: { onVerified: () => void; deleteAccountId?: string; totpOnly?: boolean }) {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await Api.account.reauthenticate(password, code.trim(), deleteAccountId);
      if (mounted.current) onVerified();
    } catch (failure) {
      setError(accountError(failure));
    } finally {
      setPassword('');
      setCode('');
      setBusy(false);
    }
  }
  return <form className="account-form" onSubmit={submit}>
    <IdentityFields totpOnly={totpOnly || Boolean(deleteAccountId)} password={password} code={code} setPassword={setPassword} setCode={setCode} />
    {error && <Callout tone="danger" role="alert">{error}</Callout>}
    <Button type="submit" icon="shield" variant="primary" loading={busy}>Confirm identity</Button>
  </form>;
}
