import { useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Api, ApiError } from '../../api';
import { useAppStore, type ThemeMode } from '../../store';
import { buildReleaseInfo, formatVersionLabel, REPO_SLUG } from '../../utils/release';
import { useShellActions, useYears } from '../shell/useShell';
import { Button, Callout, Icon, Input, Segmented, Select, Switch } from '../ui';
import { KeyboardShortcuts } from './KeyboardShortcuts';
import { AccountSettings } from '../account/AccountSettings';

// Settings page (plan Phase 7, D7: view state, not a persisted tab). Replaces
// the Settings and Year operations dialogs and the data menu. Each section is
// its own sub-page: the section menu shows one section at a time (Display
// first); the choice is not persisted and resets when Settings is reopened.

const SECTIONS = [
  { id: 'display', label: 'Display', Content: DisplaySection },
  { id: 'account', label: 'Account', Content: AccountSection },
  { id: 'years', label: 'Years', Content: YearsSection },
  { id: 'data', label: 'Import & export', Content: DataSection },
  { id: 'about', label: 'About', Content: AboutSection },
  { id: 'help', label: 'Help', Content: HelpSection },
  { id: 'danger', label: 'Danger zone', Content: DangerSection },
] as const;

type SectionId = (typeof SECTIONS)[number]['id'];

export function SettingsView() {
  const [current, setCurrent] = useState<SectionId>('display');
  const { Content } = SECTIONS.find((section) => section.id === current)!;

  return (
    <div className="prefs mode-enter">
      <div className="prefs-layout">
        <nav className="prefs-nav" aria-label="Settings sections">
          {SECTIONS.map((section) => (
            <button
              key={section.id}
              type="button"
              className={section.id === 'danger' ? 'is-danger' : undefined}
              aria-current={section.id === current ? 'true' : undefined}
              aria-controls="settings-panel"
              onClick={(event) => {
                setCurrent(section.id);
                // Keep the chosen item visible in the horizontally scrolling menu (below 760 px).
                event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' });
              }}
            >
              {section.label}
            </button>
          ))}
        </nav>
        <div className="prefs-sections" id="settings-panel">
          <Content />
        </div>
      </div>
    </div>
  );
}

function Section({ id, title, intro, danger = false, children }: {
  id: string;
  title: string;
  intro?: string;
  danger?: boolean;
  children: ReactNode;
}) {
  return (
    <section className={`prefs-section ${danger ? 'is-danger' : ''}`} aria-labelledby={`settings-${id}`}>
      <h2 id={`settings-${id}`} tabIndex={-1}>{title}</h2>
      {intro && <p className="prefs-intro">{intro}</p>}
      {children}
    </section>
  );
}

function Row({ title, description, stack = false, children }: {
  title: string;
  description?: ReactNode;
  stack?: boolean;
  children: (titleId: string) => ReactNode;
}) {
  const titleId = useId();
  return (
    <div className={`prefs-row ${stack ? 'is-stack' : ''}`}>
      <div className="prefs-row-text">
        <span id={titleId} className="prefs-row-title">{title}</span>
        {description && <span className="prefs-row-description">{description}</span>}
      </div>
      <div className="prefs-row-control">{children(titleId)}</div>
    </div>
  );
}

function DisplaySection() {
  const themeMode = useAppStore((s) => s.themeMode);
  const setThemeMode = useAppStore((s) => s.setThemeMode);
  const viewMode = useAppStore((s) => s.viewMode);
  const setViewMode = useAppStore((s) => s.setViewMode);
  const showGroupTotals = useAppStore((s) => s.showGroupTotals);
  const showNavTotals = useAppStore((s) => s.showNavTotals);
  const setShowNavTotals = useAppStore((s) => s.setShowNavTotals);
  const setShowGroupTotals = useAppStore((s) => s.setShowGroupTotals);

  return (
    <Section id="display" title="Display">
      <Row title="Theme" description="Applies to this browser only. System follows the device setting.">
        {() => (
          <Segmented<ThemeMode>
            label="Theme mode"
            value={themeMode}
            onChange={setThemeMode}
            options={[
              { value: 'light', label: 'Light', icon: 'sun' },
              { value: 'dark', label: 'Dark', icon: 'moon-stars' },
              { value: 'system', label: 'System' },
            ]}
          />
        )}
      </Row>
      <Row title="Table density" description="Compact shows more rows on screen.">
        {() => (
          <Segmented
            label="Table density"
            value={viewMode}
            onChange={setViewMode}
            options={[
              { value: 'normal', label: 'Normal' },
              { value: 'compact', label: 'Compact' },
            ]}
          />
        )}
      </Row>
      <Row title="Show group totals" description="Subtotals in group rows of Expenses and Incomes.">
        {(titleId) => <Switch checked={showGroupTotals} onChange={setShowGroupTotals} labelledBy={titleId} />}
      </Row>
      <Row title="Show totals in the sidebar" description="Yearly totals next to Expenses and Incomes and the number of goals next to Savings (screens 960 px and wider).">
        {(titleId) => <Switch checked={showNavTotals} onChange={setShowNavTotals} labelledBy={titleId} />}
      </Row>
    </Section>
  );
}

function AccountSection() {
  const { lockSession } = useShellActions();
  const demo = useAppStore(state => state.demo);
  const status = useQuery({ queryKey: ['encryption-status'], queryFn: Api.encryption.status });
  const data = status.data as { encryptionEnabled?: boolean; keyMismatch?: boolean } | undefined;
  const encryption = status.isError
    ? { tone: 'muted', icon: 'alert-triangle', text: 'Status unavailable' }
    : !data
    ? { tone: 'muted', icon: 'shield', text: 'Checking…' }
    : data.keyMismatch
    ? { tone: 'danger', icon: 'alert-triangle', text: 'Key mismatch' }
    : data.encryptionEnabled
    ? { tone: 'success', icon: 'shield', text: 'Active' }
    : { tone: 'muted', icon: 'shield', text: 'Not enabled' };

  return (
    <Section id="account" title="Account">
      {!demo && <div className="prefs-row is-stack"><AccountSettings /></div>}
      <Row title="Lock session" description={demo ? "Ends your demo session." : "Ends the current session on this browser."}>
        {() => <Button icon="lock" onClick={lockSession}>Lock now</Button>}
      </Row>
      <Row title="Encryption" description="Monetary values are stored encrypted with the server key.">
        {() => <span className={`prefs-state is-${encryption.tone}`}><Icon name={encryption.icon} size="sm" />{encryption.text}</span>}
      </Row>
    </Section>
  );
}

function YearsSection() {
  const demo = useAppStore((s) => s.demo);
  const setYear = useAppStore((s) => s.setYear);
  const qc = useQueryClient();
  const { years } = useYears();
  const [draft, setDraft] = useState('');
  const [baseYear, setBaseYear] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<null | { tone: 'success' | 'danger'; text: string }>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const hasValidYear = /^[1-9]\d{3}$/.test(draft);

  async function add(event: FormEvent) {
    event.preventDefault();
    const year = Number(draft);
    if (!hasValidYear || busy) return;
    if (years.includes(year)) {
      setMessage({ tone: 'danger', text: `Year ${year} already exists.` });
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      await Api.years.add(year, baseYear ? Number(baseYear) : undefined);
    } catch (error) {
      let text = `Could not add ${year}. Try again.`;
      if (error instanceof ApiError && error.status === 404 && baseYear) {
        text = `Source year ${baseYear} is no longer available. Choose another year or start empty.`;
      } else if (error instanceof ApiError && error.status === 409 && error.body?.error === 'Year already in database') {
        text = `Year ${year} already exists.`;
      }
      setMessage({ tone: 'danger', text });
      setBusy(false);
      return;
    }
    // A previously deleted year can still have cached ledger queries.
    qc.removeQueries({
      predicate: ({ queryKey: [kind, typeOrYear, ledgerYear] }) =>
        ((kind === 'entries' || kind === 'entry-groups') && ledgerYear === year) ||
        (kind === 'tags' && typeOrYear === year),
    });
    // F29 fix: refresh the year list before switching, otherwise the year
    // guard sees an unknown year and switches back (Phase 0 finding).
    await qc.refetchQueries({ queryKey: ['years'] });
    setYear(year);
    setDraft('');
    setBaseYear('');
    setBusy(false);
    setMessage({ tone: 'success', text: `Year ${year} added and selected as the working year.` });
    inputRef.current?.focus();
  }

  return (
    <Section id="years" title="Years" intro="The working year is chosen with the year selector.">
      <Row title="Existing years" description={years.length ? years.join(', ') : 'No years yet.'}>
        {() => null}
      </Row>
      {demo ? (
        <div className="prefs-note"><Callout>Demo data is read only. Years cannot be created or deleted.</Callout></div>
      ) : (
        <Row title="Create year" description="Start a new year for entries. It becomes the working year." stack>
          {() => (
            <form className="prefs-inline-form" onSubmit={(event) => void add(event)}>
              <Input
                ref={inputRef}
                label="Year"
                inputMode="numeric"
                placeholder="YYYY"
                maxLength={4}
                value={draft}
                readOnly={busy}
                className="prefs-year-input"
                onChange={(event) => {
                  setDraft(event.target.value.replace(/[^0-9]/g, ''));
                  setMessage(null);
                }}
              />
              {years.length > 0 && (
                <Select
                  label="Based on year"
                  className="prefs-base-year"
                  value={baseYear}
                  disabled={busy}
                  onChange={(event) => {
                    setBaseYear(event.target.value);
                    setMessage(null);
                  }}
                >
                  <option value="">Empty year</option>
                  {[...years].reverse().map((year) => <option key={year} value={year}>{year}</option>)}
                </Select>
              )}
              <Button type="submit" variant="primary" icon="square-plus" disabled={!hasValidYear} loading={busy}>Add year</Button>
              {baseYear && (
                <p className="prefs-year-preview">
                  {hasValidYear ? `Create ${draft} based on ${baseYear}.` : `Use ${baseYear} as the starting point.`}
                  {' Copies expense and income groups, entries and comments. Amounts, tags and savings start empty.'}
                </p>
              )}
              {message && (
                <p className={`prefs-message is-${message.tone}`} role={message.tone === 'danger' ? 'alert' : 'status'}>{message.text}</p>
              )}
            </form>
          )}
        </Row>
      )}
    </Section>
  );
}

function DataSection() {
  const demo = useAppStore((s) => s.demo);
  const openModal = useAppStore((s) => s.openModal);
  const [templateError, setTemplateError] = useState(false);

  async function downloadTemplate() {
    setTemplateError(false);
    try {
      await Api.downloadImportTemplate();
    } catch {
      setTemplateError(true);
    }
  }

  return (
    <Section id="data" title="Import & export">
      <Row title="Export data" description="Download selected years, Savings and Subscriptions as an XLSX workbook.">
        {() => <Button icon="table-export" onClick={() => openModal('export')}>Export…</Button>}
      </Row>
      {demo ? (
        <div className="prefs-note"><Callout>Import is not available in demo mode.</Callout></div>
      ) : (
        <Row
          title="Import data"
          description="Upload a completed template or a Mopay export. Review what will be imported or replaced."
        >
          {() => (
            <div className="prefs-actions">
              <Button variant="ghost" onClick={() => void downloadTemplate()}>Download template</Button>
              <Button icon="table-import" onClick={() => openModal('import')}>Import…</Button>
            </div>
          )}
        </Row>
      )}
      {templateError && (
        <div className="prefs-note"><Callout tone="danger" role="alert">Could not download the template. Try again.</Callout></div>
      )}
    </Section>
  );
}

function AboutSection() {
  const appVersion = useAppStore((s) => s.appVersion);
  const latestVersion = useAppStore((s) => s.latestVersion);
  const latestReleaseUrl = useAppStore((s) => s.latestReleaseUrl);
  const updateAvailable = useAppStore((s) => s.updateAvailable);
  const releaseChannel = useAppStore((s) => s.releaseChannel);
  const releaseCheck = useAppStore((s) => s.releaseCheck);
  const requestReleaseCheck = useAppStore((s) => s.requestReleaseCheck);
  const info = buildReleaseInfo({ appVersion, latestVersion, latestReleaseUrl, updateAvailable });
  const checkedAt = releaseCheck.at
    ? new Date(releaseCheck.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
    : null;
  const title = appVersion ? `MOPAY ${formatVersionLabel(appVersion)}` : 'MOPAY (dev build)';

  return (
    <Section id="about" title="About">
      <Row
        title={title}
        description={`Release channel: ${releaseChannel}${checkedAt ? ` · checked ${checkedAt}` : ''}`}
      >
        {() => (
          <div className="prefs-actions">
            {!REPO_SLUG ? (
              <span className="prefs-state is-muted">Update check not configured</span>
            ) : releaseCheck.status === 'checking' ? (
              <span className="prefs-state is-muted" role="status">Checking…</span>
            ) : releaseCheck.status === 'failed' ? (
              <span className="prefs-state is-danger" role="status"><Icon name="alert-triangle" size="sm" />Could not check for updates</span>
            ) : info?.isUpdate && info.href ? (
              <a className="prefs-state is-accent" href={info.href} target="_blank" rel="noreferrer">{info.label}</a>
            ) : releaseCheck.status === 'done' && latestVersion ? (
              <span className="prefs-state is-success"><Icon name="check" size="sm" />Up to date</span>
            ) : releaseCheck.status === 'done' ? (
              <span className="prefs-state is-muted">No published release found</span>
            ) : null}
            {REPO_SLUG && (
              <Button variant="ghost" size="sm" icon="refresh" disabled={releaseCheck.status === 'checking'} onClick={requestReleaseCheck}>
                Check again
              </Button>
            )}
          </div>
        )}
      </Row>
    </Section>
  );
}

function HelpSection() {
  return (
    <Section id="help" title="Help" intro="Keyboard shortcuts. Everything also works with a mouse or touch.">
      <div className="prefs-note">
        <KeyboardShortcuts />
      </div>
    </Section>
  );
}

function DangerSection() {
  const demo = useAppStore((s) => s.demo);
  const workingYear = useAppStore((s) => s.year);
  const openModal = useAppStore((s) => s.openModal);
  const qc = useQueryClient();
  const { years } = useYears();
  const [selected, setSelected] = useState<number[]>([]);
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<null | { tone: 'success' | 'danger'; text: string }>(null);

  // Years removed elsewhere drop out of the selection.
  const chosen = selected.filter((year) => years.includes(year) && year !== workingYear).sort((a, b) => a - b);
  const phrase = chosen.join(', ');
  const confirmed = chosen.length > 0 && confirmation.replace(/\s/g, '') === phrase.replace(/\s/g, '');
  const target = chosen.length === 1 ? String(chosen[0]) : `${chosen.length} years`;

  const toggle = (year: number) => {
    setMessage(null);
    setConfirmation('');
    setSelected((current) => (current.includes(year) ? current.filter((value) => value !== year) : [...current, year]));
  };

  async function remove(event: FormEvent) {
    event.preventDefault();
    if (!confirmed || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await Api.years.remove(chosen);
      setSelected([]);
      setConfirmation('');
      setMessage({ tone: 'success', text: `Deleted ${phrase}.` });
      await qc.invalidateQueries({ queryKey: ['years'] });
    } catch {
      setMessage({ tone: 'danger', text: `Could not delete ${phrase}. Try again.` });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section id="danger" title="Danger zone" danger>
      {demo ? (
        <div className="prefs-note"><Callout>Demo data is read only. Years cannot be deleted.</Callout></div>
      ) : (
        <Row
          title="Delete years"
          description="Permanently removes entries, groups and tags of the selected years. The working year cannot be deleted; choose another working year first."
          stack
        >
          {() => (
            <form className="prefs-delete" onSubmit={(event) => void remove(event)}>
              <fieldset className="prefs-year-list">
                <legend className="sr-only">Years to delete</legend>
                {years.map((year) => {
                  const working = year === workingYear;
                  return (
                    <label key={year} className={working ? 'is-disabled' : undefined}>
                      <input type="checkbox" checked={!working && selected.includes(year)} disabled={working} onChange={() => toggle(year)} />
                      <span>{year}</span>
                      {working && <>{' '}<span className="prefs-tag">working year</span></>}
                    </label>
                  );
                })}
              </fieldset>
              {chosen.length > 0 && (
                <>
                  <Callout tone="warning">
                    <p>Deleting {phrase} cannot be undone. Export a backup first if you might need it.</p>
                    <Button variant="ghost" size="sm" icon="table-export" onClick={() => openModal('export')}>Export a backup</Button>
                  </Callout>
                  <div className="prefs-inline-form">
                    <Input
                      label={`Type ${phrase} to confirm`}
                      value={confirmation}
                      autoComplete="off"
                      onChange={(event) => setConfirmation(event.target.value)}
                    />
                    <Button type="submit" variant="danger" icon="trash" disabled={!confirmed} loading={busy}>Delete {target}</Button>
                  </div>
                </>
              )}
              {message && (
                <p className={`prefs-message is-${message.tone}`} role={message.tone === 'danger' ? 'alert' : 'status'}>{message.text}</p>
              )}
            </form>
          )}
        </Row>
      )}
    </Section>
  );
}
