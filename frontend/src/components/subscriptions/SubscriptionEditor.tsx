import { useState, type FormEvent } from 'react';
import { Api, ApiError } from '../../api';
import { Button, Callout, Dialog, Input, Select, Textarea } from '../ui';
import { CurrencyPicker } from './CurrencyPicker';
import { cycles, isSubscriptionCurrency, offsetDay, subscriptionPriceScale, type CycleMonths, type Subscription } from './model';

type Props = {
  today: string;
  item?: Subscription;
  keep: boolean;
  onClose: () => void;
  onSaved: () => void;
};

export function SubscriptionEditor({ today, item, keep, onClose, onSaved }: Props) {
  const [kind, setKind] = useState(keep ? 'paid' : item?.kind ?? 'paid');
  const [start, setStart] = useState(item?.startOn ?? today);
  const [charge, setCharge] = useState(item?.firstChargeOn ?? (item ? '' : today));
  const [cancel, setCancel] = useState(keep ? '' : item?.cancelBy ?? '');
  const [currency, setCurrency] = useState<string>(item?.currency ?? 'PLN');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const trial = kind === 'trial';
  const title = keep ? 'Keep subscription' : item ? 'Edit subscription' : 'Add subscription';

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const form = new FormData(event.currentTarget);
    const read = (field: string) => String(form.get(field) ?? '').trim();
    const amount = read('price');
    if (!isSubscriptionCurrency(currency)) {
      setError('Choose a supported currency.');
      return;
    }
    const scale = subscriptionPriceScale(currency);
    const pricePattern = scale === 1 ? /^\d+$/ : /^\d+(?:[.,]\d{1,2})?$/;
    if (amount && !pricePattern.test(amount)) {
      setError(scale === 1 ? 'Enter a whole number for JPY.' : 'Enter a price with up to two decimal places.');
      return;
    }
    const [whole, cents = ''] = amount.split(/[.,]/);
    setSaving(true);
    setError('');
    try {
      await Api.subscriptions.save({
        name: read('name'), kind, cycleMonths: Number(read('cycle')) as CycleMonths,
        currency, priceMinor: amount ? Number(whole) * scale + Number(cents.padEnd(2, '0')) : null,
        startOn: start, firstChargeOn: charge || null, trialEndsOn: trial ? read('trialEnd') || null : null,
        cancelBy: cancel || null, manageUrl: read('url') || null, notes: read('notes'),
      }, item?.id);
      onSaved();
    } catch (reason) {
      setError(reason instanceof ApiError && reason.status < 500 ? reason.message : 'Could not save the subscription. Try again.');
      setSaving(false);
    }
  }

  function changeKind(value: 'paid' | 'trial') {
    setKind(value);
    if (value === 'trial' && charge === start) setCharge('');
    if (value === 'paid' && !charge) setCharge(start);
  }

  return (
    <Dialog open title={title} mobileAlign="top" onClose={onClose} dismissible={!saving}>
      <form className="dialog-form subscription-form" onSubmit={(event) => void submit(event)}>
        {error && <Callout tone="danger" role="alert">{error}</Callout>}
        <fieldset disabled={saving} className="subscription-fields">
          <Input label="Name" name="name" className="subscription-field-wide" autoFocus={!keep} required maxLength={80} defaultValue={item?.name} />
          {!item && <Select label="Type" value={kind} onChange={(event) => changeKind(event.target.value === 'trial' ? 'trial' : 'paid')}>
            <option value="paid">Paid</option><option value="trial">Trial</option>
          </Select>}
          <Select label="Billing cycle" name="cycle" defaultValue={item?.cycleMonths ?? 1}>
            {Object.entries(cycles).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </Select>
          <div className="subscription-price-fields">
            <Input label={trial ? 'Price after trial' : 'Price per cycle'} name="price"
              inputMode={currency === 'JPY' ? 'numeric' : 'decimal'} maxLength={12} required={!trial}
              placeholder={trial ? 'Unknown' : undefined}
              defaultValue={item?.priceMinor == null ? '' : String(item.priceMinor / subscriptionPriceScale(item.currency))} />
            <CurrencyPicker value={currency} onChange={setCurrency} />
          </div>
          <Input label="Start date" className="subscription-start-field" type="date" min="1000-01-01" max="9999-12-31" required value={start}
            onChange={(event) => {
              const next = event.target.value;
              if (!trial && charge === start) setCharge(next);
              setStart(next);
            }} />
          <Input label={trial ? 'First possible charge' : keep ? 'First actual charge' : 'First charge'}
            type="date" min={start || '1000-01-01'} max="9999-12-31" required={!trial} value={charge}
            onChange={(event) => {
              const next = event.target.value;
              setCharge(next);
              if (trial && next > start && !cancel) setCancel(offsetDay(next, -1));
            }} />
          <Input label="Cancel by" type="date" min={start || '1000-01-01'} max={trial && charge ? charge : '9999-12-31'} value={cancel} required={trial}
            hint={trial ? 'Confirm the deadline shown by the provider.' : 'Optional deadline for the next renewal.'}
            onChange={(event) => setCancel(event.target.value)} />
          {trial && <Input label="Trial ends" name="trialEnd" type="date" min={start || '1000-01-01'} max={charge || '9999-12-31'} defaultValue={item?.trialEndsOn ?? ''} />}
          <details className="subscription-extra subscription-field-wide" open={item?.manageUrl || item?.notes ? true : undefined}>
            <summary>Management link and notes</summary>
            <Input label="Management link" name="url" type="url" maxLength={1000} defaultValue={item?.manageUrl ?? ''} />
            <Textarea label="Notes" name="notes" maxLength={500} defaultValue={item?.notes} />
          </details>
        </fieldset>
        <div className="subscription-dialog-actions">
          <Button type="button" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" variant="primary" icon={item ? 'check' : 'square-plus'} loading={saving}>{item ? (keep ? 'Keep subscription' : 'Save changes') : 'Add subscription'}</Button>
        </div>
      </form>
    </Dialog>
  );
}
