import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ModalBase } from './ModalBase';
import { useAppStore } from '../../store';
import { Api, ApiError, savingsQueryKey, type CollectionImportMode, type WorkbookCollection } from '../../api';
import { Button, Callout, Icon, Select } from '../ui';
import { subscriptionsQueryKey } from '../subscriptions/model';

const collectionLabels = { savings: 'Savings', subscriptions: 'Subscriptions' } as const;
const collectionKeys: WorkbookCollection[] = ['savings', 'subscriptions'];
type CollectionPreview = { count: number; existing: number; items?: number; limit?: number };
type ImportCollections = Partial<Record<WorkbookCollection, CollectionPreview>>;
type CollectionModes = Record<WorkbookCollection, CollectionImportMode>;
const skipCollections: CollectionModes = { savings: 'skip', subscriptions: 'skip' };

type ImportApiBody = {
  error?: string;
  message?: string;
  years?: unknown;
  issues?: unknown;
  issueCount?: unknown;
};

// Template problems/warnings reported by the server with their location.
type ImportIssue = { sheet?: string; cell?: string; message: string };

type ImportYear = {
  year: number;
  exists: boolean;
  mode: CollectionImportMode;
  incomes?: number;
  expenses?: number;
  groups?: number;
};

type ImportMessage = { type: 'ok' | 'err'; text: string; issues?: ImportIssue[]; hiddenIssues?: number };
type ImportFile = { name: string; data: string };

type ParsedImportError =
  | { kind: 'refresh_preview'; message: string }
  | { kind: 'import_in_progress'; message: string }
  | { kind: 'sqlite_busy'; message: string }
  | { kind: 'auth'; message: string }
  | { kind: 'key_mismatch'; message: string }
  | { kind: 'validation_invalid_file'; message: string }
  | { kind: 'invalid_template'; message: string; issues: ImportIssue[]; hiddenIssues: number }
  | { kind: 'other'; message: string };

function asImportApiBody(value: unknown): ImportApiBody {
  return value && typeof value === 'object' ? (value as ImportApiBody) : {};
}

function parseYears(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => Number(item)).filter((item) => Number.isInteger(item));
}

function parseIssues(value: unknown): ImportIssue[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => item && typeof item === 'object' && typeof item.message === 'string')
    .map((item) => ({
      message: item.message,
      sheet: typeof item.sheet === 'string' ? item.sheet : undefined,
      cell: typeof item.cell === 'string' ? item.cell : undefined,
    }));
}

const issueLocation = (issue: ImportIssue) =>
  [issue.sheet && `Sheet ${issue.sheet}`, issue.cell].filter(Boolean).join(', ');

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

const isXlsxName = (name: string) => /\.xlsx$/i.test(name.trim());

function parseImportError(error: unknown): ParsedImportError {
  if (!(error instanceof ApiError)) {
    return { kind: 'other', message: 'Import failed. Please check the template and try again.' };
  }
  const body = asImportApiBody(error.body);
  const code = typeof body.error === 'string' ? body.error : '';
  const message = typeof body.message === 'string' && body.message.trim() ? body.message : error.message;

  if (code === 'OVERWRITE_REQUIRED') {
    const years = parseYears(body.years);
    return {
      kind: 'refresh_preview',
      message:
        years.length > 0
          ? `Years already in Mopay: ${years.join(', ')}. Choose Skip or Replace.`
          : 'One or more selected years already exist. Choose Skip or Replace.',
    };
  }
  if (code === 'IMPORT_PREVIEW_STALE') return { kind: 'refresh_preview', message };
  if (code === 'IMPORT_IN_PROGRESS') {
    return { kind: 'import_in_progress', message: message || 'Another import is currently running. Please wait.' };
  }
  if (code === 'SQLITE_BUSY') {
    return { kind: 'sqlite_busy', message: message || 'Database is busy/locked. Please retry.' };
  }
  if (code === 'AUTH_REQUIRED' || code === 'AUTH_EXPIRED' || error.status === 401) {
    return { kind: 'auth', message: 'Session expired. Unlock with PIN and try import again.' };
  }
  if (code === 'ENCRYPTION_KEY_MISMATCH') {
    return {
      kind: 'key_mismatch',
      message: message || 'Encryption key mismatch detected. Restore previous key or reset data before import.',
    };
  }
  if (code === 'INVALID_TEMPLATE') {
    const issues = parseIssues(body.issues);
    const issueCount = typeof body.issueCount === 'number' ? body.issueCount : issues.length;
    return {
      kind: 'invalid_template',
      message: message || 'The file does not match the import template.',
      issues,
      hiddenIssues: Math.max(0, issueCount - issues.length),
    };
  }
  if (code === 'INVALID_FILE' || code === 'INVALID_NAME' || code === 'MISSING_DATA') {
    return { kind: 'validation_invalid_file', message: message || 'Invalid template file. Check Guide' };
  }
  return { kind: 'other', message: message || 'Import failed. Please check the template and try again.' };
}

function ImportChoice({ name, details, hint, error, mode, canAdd, canReplace, disabled, onChange }: {
  name: string;
  details: string;
  hint: string;
  error?: string;
  mode: CollectionImportMode;
  canAdd: boolean;
  canReplace: boolean;
  disabled: boolean;
  onChange: (mode: CollectionImportMode) => void;
}) {
  const label = `Action for ${name}`;
  return (
    <li className="dialog-import-row">
      <div className="dialog-import-details">
        <strong>{name}</strong>
        <p>{details}</p>
      </div>
      <Select
        className="dialog-import-choice"
        label={label}
        aria-label={label}
        value={mode}
        disabled={disabled}
        hint={<span aria-live="polite">{hint}</span>}
        error={error}
        onChange={(event) => {
          const value = event.target.value;
          if (value === 'skip' || value === 'append' || value === 'replace') onChange(value);
        }}
      >
        <option value="skip">Skip</option>
        {canAdd && <option value="append">Add</option>}
        {canReplace && <option value="replace">Replace</option>}
      </Select>
    </li>
  );
}

export function ImportModal() {
  const { modals, closeModal } = useAppStore();
  const open = modals.import;
  const qc = useQueryClient();
  const inputRef = useRef<HTMLInputElement>(null);
  const [message, setMessage] = useState<null | ImportMessage>(null);
  const [warnings, setWarnings] = useState<ImportIssue[]>([]);
  const [isValidating, setIsValidating] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [payload, setPayload] = useState<null | (ImportFile & { replacementRevisions: Record<string, string> })>(null);
  const [years, setYears] = useState<ImportYear[]>([]);
  const [confirmReplacement, setConfirmReplacement] = useState(false);
  const [collections, setCollections] = useState<ImportCollections>({});
  const [collectionModes, setCollectionModes] = useState<CollectionModes>(skipCollections);
  // Success messages fade after 5 s; errors stay until the next action or until
  // the dialog closes, so a failure is not missed while the user looks away.
  useEffect(() => {
    if (message?.type !== 'ok') return;
    const tm = setTimeout(() => setMessage(null), 5000);
    return () => clearTimeout(tm);
  }, [message]);

  useEffect(() => {
    if (!open) {
      setMessage(null);
      setIsValidating(false);
      setIsImporting(false);
      setPayload(null);
      setYears([]);
      setCollections({});
      setCollectionModes(skipCollections);
      setWarnings([]);
      setConfirmReplacement(false);
    }
  }, [open]);

  async function downloadTemplate() {
    try {
      await Api.downloadImportTemplate();
    } catch {
      setMessage({ type: 'err', text: 'Could not download the template. Try again.' });
    }
  }

  function openGuide() {
    window.open('https://github.com/pbuzdygan/mopay/wiki', '_blank', 'noopener,noreferrer');
  }

  function handleImportClick() {
    setMessage(null);
    inputRef.current?.click();
  }

  function toBase64(file: File) {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Failed to read file'));
      reader.onload = () => {
        const result = String(reader.result || '');
        const base64 = result.includes(',') ? result.split(',')[1] : result;
        resolve(base64);
      };
      reader.readAsDataURL(file);
    });
  }

  function clearPreview() {
    setYears([]);
    setCollections({});
    setCollectionModes(skipCollections);
    setWarnings([]);
    setPayload(null);
    setConfirmReplacement(false);
  }

  async function loadPreview(file: ImportFile, notice?: string) {
    const result = await Api.validateImportTemplate(file);
    const nextYears: ImportYear[] = (result.years ?? []).map((item: Omit<ImportYear, 'mode'>) => ({
      ...item,
      mode: item.exists ? 'skip' : 'append',
    }));
    const nextCollections: ImportCollections = result.collections ?? {};
    setYears(nextYears);
    setCollections(nextCollections);
    setCollectionModes({
      savings: nextCollections.savings?.count && !nextCollections.savings.existing ? 'append' : 'skip',
      subscriptions: nextCollections.subscriptions?.count && !nextCollections.subscriptions.existing ? 'append' : 'skip',
    });
    setWarnings(parseIssues(result.warnings));
    setPayload({ ...file, replacementRevisions: result.replacementRevisions ?? {} });
    if (!nextYears.length && !collectionKeys.some(key => nextCollections[key]?.count)) {
      setMessage({ type: 'err', text: 'The workbook has no data to import.' });
    } else if (notice) {
      setMessage({ type: 'err', text: notice });
    }
  }

  function showValidationError(error: unknown) {
    const parsed = parseImportError(error);
    if (parsed.kind === 'invalid_template') {
      setMessage({ type: 'err', text: parsed.message, issues: parsed.issues, hiddenIssues: parsed.hiddenIssues });
    } else if (parsed.kind === 'other' && !(error instanceof ApiError && typeof error.body?.message === 'string')) {
      setMessage({ type: 'err', text: 'Invalid template structure. Check Guide' });
    } else {
      setMessage({ type: 'err', text: parsed.message });
    }
  }

  async function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    setMessage(null);
    clearPreview();

    // Any file name is fine (e.g. "mopay_import_template (1).xlsx"); the server checks the content.
    if (!isXlsxName(file.name)) {
      setMessage({
        type: 'err',
        text: 'Select an .xlsx file based on the Mopay import template. Check Guide',
      });
      return;
    }

    try {
      setIsValidating(true);
      const data = await toBase64(file);
      await loadPreview({ name: file.name, data });
    } catch (error) {
      showValidationError(error);
    } finally {
      setIsValidating(false);
    }
  }

  const overwriteYears = years.filter(item => item.mode === 'replace').map(item => item.year);
  const importYears = years.filter(item => item.mode !== 'skip').map(item => item.year);
  const visibleCollections = collectionKeys.filter(key => collections[key]?.count);
  const selectedCollections = visibleCollections.filter(key => collectionModes[key] !== 'skip');
  const replacements = [
    ...(overwriteYears.length ? [`Replace ledger data for ${overwriteYears.join(', ')}.`] : []),
    ...selectedCollections.flatMap(key => {
      const preview = collections[key];
      if (!preview || collectionModes[key] !== 'replace') return [];
      const unit = key === 'savings' ? 'savings goal' : 'subscription';
      return [`Replace ${plural(preview.existing, `existing ${unit}`)} with ${preview.count} from the file.`];
    }),
  ];
  const subscriptions = collections.subscriptions;
  const subscriptionAllocationError = collectionModes.subscriptions === 'append' &&
    subscriptions?.limit != null && subscriptions.existing + subscriptions.count > subscriptions.limit
    ? `Adding these records exceeds the limit of ${subscriptions.limit}, including archived subscriptions.`
    : undefined;
  const canImport =
    Boolean(payload && (importYears.length || selectedCollections.length)) &&
    (!replacements.length || confirmReplacement) &&
    !subscriptionAllocationError &&
    !isImporting;

  function changeSelection() {
    setMessage(null);
    setConfirmReplacement(false);
  }

  async function handleConfirmImport() {
    if (!payload || !canImport) return;
    setMessage(null);
    setIsImporting(true);
    try {
      const result = await Api.importData({
        ...payload, overwriteYears, importYears, collections: collectionModes,
      });
      const affectedYears = new Set<number>(result.imported ?? []);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['years'] }),
        qc.invalidateQueries({
          predicate: ({ queryKey: [kind, typeOrYear, ledgerYear] }) =>
            ((kind === 'entries' || kind === 'entry-groups') && affectedYears.has(Number(ledgerYear))) ||
            (kind === 'tags' && affectedYears.has(Number(typeOrYear))),
        }),
        ...(result.collections?.savings ? [qc.invalidateQueries({ queryKey: savingsQueryKey })] : []),
        ...(result.collections?.subscriptions ? [qc.invalidateQueries({ queryKey: subscriptionsQueryKey })] : []),
      ]);
      const imported = [
        ...(affectedYears.size ? [plural(affectedYears.size, 'year')] : []),
        ...(result.collections?.savings ? [plural(result.collections.savings, 'savings goal')] : []),
        ...(result.collections?.subscriptions ? [plural(result.collections.subscriptions, 'subscription')] : []),
      ];
      setMessage({ type: 'ok', text: imported.length ? `Imported ${imported.join(', ')}.` : 'No data imported.' });
      clearPreview();
    } catch (err) {
      if (err instanceof ApiError && err.body?.error === 'SUBSCRIPTION_LIMIT' && subscriptions &&
          typeof err.body.existing === 'number' && typeof err.body.limit === 'number') {
        setCollections({
          ...collections,
          subscriptions: { ...subscriptions, existing: err.body.existing, limit: err.body.limit },
        });
        setConfirmReplacement(false);
        return;
      }
      const parsed = parseImportError(err);
      if (parsed.kind === 'refresh_preview') {
        clearPreview();
        try {
          await loadPreview({ name: payload.name, data: payload.data }, parsed.message);
        } catch (error) {
          showValidationError(error);
        }
        return;
      }
      if (parsed.kind === 'invalid_template') {
        setMessage({ type: 'err', text: parsed.message, issues: parsed.issues, hiddenIssues: parsed.hiddenIssues });
        return;
      }
      setMessage({ type: 'err', text: parsed.message });
    } finally {
      setIsImporting(false);
    }
  }

  return (
    <ModalBase
      open={open}
      title="Import data"
      icon={<Icon name="table-import" />}
      onClose={() => closeModal('import')}
      size="md"
      disableClose={isValidating || isImporting}
    >
      <div className="dialog-form">
        <input ref={inputRef} type="file" accept=".xlsx" hidden onChange={handleFileChange} />
        {payload ? (
          <div className="dialog-import-file">
            <strong>{payload.name}</strong>
            <Button variant="ghost" disabled={isImporting} onClick={handleImportClick}>Change file</Button>
          </div>
        ) : (
          <div className="dialog-import-actions">
            <Button onClick={downloadTemplate} disabled={isValidating}>Download template</Button>
            <Button variant="ghost" onClick={openGuide}>Guide (wiki)</Button>
          </div>
        )}

        {payload && (years.length > 0 || visibleCollections.length > 0) && (
          <ul className="dialog-import-rows" aria-label="Import selection">
            {visibleCollections.map(key => {
              const preview = collections[key];
              if (!preview) return null;
              const unit = key === 'savings' ? 'goal' : 'subscription';
              const mode = collectionModes[key];
              const count = mode === 'replace' ? preview.count : preview.existing + (mode === 'append' ? preview.count : 0);
              return (
                <ImportChoice
                  key={key}
                  name={collectionLabels[key]}
                  details={`${plural(preview.count, unit)} in file · ${preview.existing} in Mopay`}
                  hint={`${plural(count, unit)} ${mode === 'skip' ? 'kept' : 'after import'}`}
                  error={key === 'subscriptions' ? subscriptionAllocationError : undefined}
                  mode={mode}
                  canAdd
                  canReplace={preview.existing > 0}
                  disabled={isImporting}
                  onChange={value => {
                    changeSelection();
                    setCollectionModes(modes => ({ ...modes, [key]: value }));
                  }}
                />
              );
            })}
            {years.map(item => {
              const entries = (item.incomes ?? 0) + (item.expenses ?? 0);
              const entryCount = `${entries} ${entries === 1 ? 'entry' : 'entries'}`;
              return (
                <ImportChoice
                  key={item.year}
                  name={String(item.year)}
                  details={`${entryCount} in file · ${item.exists ? 'year exists' : 'new year'}`}
                  hint={item.mode !== 'skip'
                    ? `${entryCount} after import`
                    : item.exists ? 'Current entries kept' : 'Year skipped'}
                  mode={item.mode}
                  canAdd={!item.exists}
                  canReplace={item.exists}
                  disabled={isImporting}
                  onChange={value => {
                    changeSelection();
                    setYears(previous => previous.map(year => year.year === item.year ? { ...year, mode: value } : year));
                  }}
                />
              );
            })}
          </ul>
        )}

        {message && (
          <Callout tone={message.type === 'ok' ? 'success' : 'danger'} role={message.type === 'ok' ? 'status' : 'alert'}>
            {message.text}
            {message.issues && message.issues.length > 0 && (
              <ul className="dialog-import-issues">
                {message.issues.map((issue, index) => (
                  <li key={index}>
                    {issueLocation(issue) && <strong>{issueLocation(issue)}: </strong>}
                    {issue.message}
                  </li>
                ))}
                {(message.hiddenIssues ?? 0) > 0 && <li>…and {message.hiddenIssues} more</li>}
              </ul>
            )}
          </Callout>
        )}
        {warnings.length > 0 && (
          <Callout tone="warning" title="Check before importing">
            <ul className="dialog-import-issues">
              {warnings.map((warning, index) => (
                <li key={index}>
                  {warning.sheet && <strong>Sheet {warning.sheet}: </strong>}
                  {warning.message}
                </li>
              ))}
            </ul>
          </Callout>
        )}
        {replacements.length > 0 && (
          <Callout tone="warning">
            <label className="dialog-confirm">
              <input
                type="checkbox"
                checked={confirmReplacement}
                disabled={isImporting}
                aria-describedby="import-replacement-details"
                onChange={(event) => setConfirmReplacement(event.target.checked)}
              />
              <span>Confirm replacement</span>
            </label>
            <p id="import-replacement-details">{replacements.join(' ')}</p>
          </Callout>
        )}

        <div className="ui-dialog-actions">
          <Button variant="ghost" disabled={isValidating || isImporting} onClick={() => closeModal('import')}>Close</Button>
          {payload ? (
            <Button variant="primary" icon="table-import" disabled={!canImport} loading={isImporting} onClick={handleConfirmImport}>
              Import
            </Button>
          ) : (
            <Button variant="primary" icon="table-import" disabled={isImporting} loading={isValidating} onClick={handleImportClick}>
              Choose XLSX file
            </Button>
          )}
        </div>
      </div>
    </ModalBase>
  );
}
