import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ModalBase } from './ModalBase';
import { useAppStore } from '../../store';
import { Api, ApiError } from '../../api';
import { Button, Callout, Icon } from '../ui';
import { ConfirmIdentity } from '../account/AccountAccess';

export function ExportModal(){
  const { modals, closeModal } = useAppStore();
  const open = modals.export;
  const yearsQ = useQuery({ queryKey: ['years'], queryFn: Api.years.list });
  const years = (yearsQ.data?.years ?? []) as number[];
  const [sel, setSel] = useState<number[]>([]);
  const [savings, setSavings] = useState(false);
  const [subscriptions, setSubscriptions] = useState(false);
  const canExport = Boolean(sel.length || savings || subscriptions);
  const [message, setMessage] = useState<null | { type: 'ok' | 'err'; text: string }>(null);
  const [needsConfirmation, setNeedsConfirmation] = useState(false);
  const [isExporting, setIsExporting] = useState(false);

  useEffect(() => {
    if (!open) {
      setSel([]);
      setSavings(false);
      setSubscriptions(false);
      setMessage(null);
      setIsExporting(false);
      setNeedsConfirmation(false);
    }
  }, [open]);

  // Success messages fade after 5 s; errors stay until the next action or until
  // the dialog closes, so a failure is not missed while the user looks away.
  useEffect(() => {
    if (message?.type !== 'ok') return;
    const tm = setTimeout(() => setMessage(null), 5000);
    return () => clearTimeout(tm);
  }, [message]);

  async function doExport(){
    if (!canExport) return;
    setIsExporting(true);
    setMessage(null);
    try {
      await Api.exportWorkbook({ years: sel, savings, subscriptions });
      setMessage({ type: 'ok', text: 'Export completed.' });
    } catch (error) {
      if (error instanceof ApiError && error.body?.error === 'REAUTH_REQUIRED') {
        setNeedsConfirmation(true);
        return;
      }
      setMessage({ type: 'err', text: error instanceof ApiError ? error.message : 'Export failed. Please try again.' });
    } finally {
      setIsExporting(false);
    }
  }

  return (
    <ModalBase
      open={open}
      title="Export data"
      icon={<Icon name="table-export" />}
      onClose={() => closeModal("export")}
      size="md"
    >
      <div className="dialog-form">
        <div role="group" aria-labelledby="export-years-label" className="dialog-years-field">
          <p id="export-years-label" className="ui-field-label">Choose years to export</p>
          <div className="dialog-years">
            {years.map((y) => (
              <button
                key={y}
                type="button"
                className="dialog-export-option"
                aria-pressed={sel.includes(y)}
                onClick={() => setSel((p) => (p.includes(y) ? p.filter((v) => v !== y) : [...p, y]))}
              >
                {y}
              </button>
            ))}
            {!years.length && <p className="dialog-years-empty">No years available.</p>}
          </div>
        </div>
        <div role="group" aria-label="Additional worksheets"
          className={years.length ? 'dialog-export-collections has-divider' : 'dialog-export-collections'}>
          <button type="button" className="dialog-export-option" aria-pressed={savings}
            onClick={() => setSavings(selected => !selected)}>
            <Icon name="pig-money" size="sm" /> Savings
          </button>
          <button type="button" className="dialog-export-option" aria-pressed={subscriptions}
            onClick={() => setSubscriptions(selected => !selected)}>
            <Icon name="calendar-repeat" size="sm" /> Subscriptions
          </button>
        </div>
        {needsConfirmation && <ConfirmIdentity onVerified={() => {
          setNeedsConfirmation(false);
          void doExport();
        }} />}
        {message && (
          <Callout tone={message.type === 'ok' ? 'success' : 'danger'} role={message.type === 'ok' ? 'status' : 'alert'}>
            {message.text}
          </Callout>
        )}
        <div className="ui-dialog-actions dialog-actions-split">
          <Button variant="ghost" onClick={() => { setSel([]); setSavings(false); setSubscriptions(false); }} disabled={!canExport || isExporting}>
            Clear selection
          </Button>
          <span className="dialog-actions-end">
            <Button variant="ghost" onClick={() => closeModal('export')}>
              Close
            </Button>
            <Button variant="primary" icon="table-export" disabled={!canExport || needsConfirmation} loading={isExporting} onClick={doExport}>
              Export
            </Button>
          </span>
        </div>
      </div>
    </ModalBase>
  );
}
