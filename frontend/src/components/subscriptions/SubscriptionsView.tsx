import { useState } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { Api } from '../../api';
import { useAppStore } from '../../store';
import { Button, Callout, Dialog, Icon } from '../ui';
import { SubscriptionEditor } from './SubscriptionEditor';
import { SubscriptionCalendar } from './SubscriptionCalendar';
import { compareSubscriptionDates, cycles, downloadCancellation, formatDay, isSubscriptionDue, priceText, subscriptionsQueryKey, type Subscription } from './model';

function actionText(item: Subscription) {
  const { kind, date } = item.nextAction;
  if (!date) return 'No charge scheduled';
  const label = {
    cancelled: 'Cancelled', review: 'Review overdue', cancel: 'Cancel by',
    charge: item.kind === 'trial' ? 'Possible first charge' : 'Planned charge',
  }[kind];
  return `${label} · ${formatDay(date)}`;
}

function SubscriptionDetails({ item, demo, onClose, onEdit, onArchive }: {
  item: Subscription;
  demo: boolean;
  onClose: () => void;
  onEdit: (keep: boolean) => void;
  onArchive: () => Promise<void>;
}) {
  const [confirm, setConfirm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const active = !item.cancelledOn;

  async function archive() {
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      await Api.subscriptions.archive(item.id);
      await onArchive();
    } catch {
      setError('Could not archive this subscription. Try again.');
      setSaving(false);
    }
  }

  return (
    <Dialog open title={item.name} mobileAlign="bottom" size="sm" onClose={onClose} dismissible={!saving}>
      <div className="subscription-details">
        <p className="subscription-details-status">{actionText(item)}</p>
        <dl>
          <div><dt>Type</dt><dd>{item.kind === 'trial' ? 'Trial' : 'Paid subscription'}</dd></div>
          <div><dt>Billing cycle</dt><dd>{cycles[item.cycleMonths]}</dd></div>
          <div><dt>{item.kind === 'trial' ? 'Price after trial' : 'Price per cycle'}</dt><dd>{priceText(item.priceMinor)}</dd></div>
          <div><dt>Start date</dt><dd>{formatDay(item.startOn)}</dd></div>
          {item.trialEndsOn && <div><dt>Trial ends</dt><dd>{formatDay(item.trialEndsOn)}</dd></div>}
          {item.firstChargeOn && <div><dt>{item.kind === 'trial' ? 'First possible charge' : 'First charge'}</dt><dd>{formatDay(item.firstChargeOn)}</dd></div>}
          {item.cancelBy && <div><dt>Cancel by</dt><dd>{formatDay(item.cancelBy)}</dd></div>}
        </dl>
        {item.manageUrl && <a className="subscription-manage-link" href={item.manageUrl} target="_blank" rel="noopener noreferrer">Open provider website <Icon name="chevron-right" size="sm" /></a>}
        {item.notes && <p className="subscription-notes">{item.notes}</p>}
        {active && item.cancelBy && !confirm && (
          <div className="subscription-calendar-download">
            <Button icon="calendar-month" onClick={() => downloadCancellation(item)}>Add to calendar</Button>
            <p>Set a reminder in your calendar app.</p>
          </div>
        )}
        {error && <Callout tone="danger" role="alert">{error}</Callout>}
        {active && !demo && (confirm ? (
          <>
            <Callout>Confirm that you cancelled with the provider. Mopay will archive this subscription and clear future scheduled events.</Callout>
            <div className="subscription-dialog-actions">
              <Button onClick={() => setConfirm(false)} disabled={saving}>Back</Button>
              <Button variant="danger" loading={saving} onClick={() => void archive()}>Archive subscription</Button>
            </div>
          </>
        ) : (
          <div className="subscription-dialog-actions">
            <Button variant="ghost" onClick={() => setConfirm(true)}>Mark cancelled</Button>
            <Button icon="edit" onClick={() => onEdit(false)}>Edit</Button>
            {item.kind === 'trial' && <Button variant="primary" icon="check" onClick={() => onEdit(true)}>Keep subscription</Button>}
          </div>
        ))}
      </div>
    </Dialog>
  );
}

function SubscriptionList({ items, archived, today, onOpen }: {
  items: Subscription[]; archived: boolean; today: string; onOpen: (id: number) => void;
}) {
  return (
    <section className="subscriptions-panel" aria-label={archived ? 'Archived subscriptions' : 'Active subscriptions'}>
      <div className="subscription-list-head" aria-hidden="true">
        <span>Subscription</span><span>Cycle</span><span>Price per cycle</span><span>Next action</span>
      </div>
      <ul className="subscription-list">
        {items.map((item) => (
          <li key={item.id}>
            <button type="button" className="subscription-row" onClick={() => onOpen(item.id)}>
              <span className="subscription-name"><strong>{item.name}</strong>{item.kind === 'trial' && <small>Trial</small>}</span>
              <span className="subscription-cycle">{cycles[item.cycleMonths]}</span>
              <span className="subscription-price">
                {priceText(item.priceMinor)}
                {item.kind === 'trial' && item.priceMinor !== null && <small>after trial</small>}
              </span>
              <span className={isSubscriptionDue(item, today) ? 'subscription-action subscription-warning' : 'subscription-action'}>
                {isSubscriptionDue(item, today) && <Icon name="alert-triangle" size="sm" />}
                {actionText(item)}
              </span>
              <Icon name="chevron-right" size="sm" className="subscription-row-chevron" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export default function SubscriptionsView() {
  const view = useAppStore((s) => s.subscriptionView);
  const search = useAppStore((s) => s.searchQuery).trim().toLowerCase();
  const demo = useAppStore((s) => s.demo);
  const addOpen = useAppStore((s) => s.modals.addSubscription);
  const closeModal = useAppStore((s) => s.closeModal);
  const qc = useQueryClient();
  const [month, setMonth] = useState<string | null>(null);
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [archived, setArchived] = useState(false);
  const detailsId = useAppStore((s) => s.subscriptionDetailsId);
  const setDetailsId = useAppStore((s) => s.setSubscriptionDetailsId);
  const [animateEntrance] = useState(() => detailsId === null);
  const [edit, setEdit] = useState<{ item: Subscription; keep: boolean } | null>(null);

  const query = useQuery({
    queryKey: [...subscriptionsQueryKey, month], queryFn: () => Api.subscriptions.list(month),
    placeholderData: keepPreviousData, staleTime: 30_000, refetchInterval: 60_000,
  });
  const data = query.data;
  if (!data) {
    return query.isError
      ? <Callout tone="danger" title="Could not load subscriptions."><Button icon="refresh" onClick={() => void query.refetch()}>Retry</Button></Callout>
      : <p className="subscriptions-loading" role="status">Loading subscriptions…</p>;
  }

  const { today, subscriptions } = data;
  const active = subscriptions.filter((item) => !item.cancelledOn);
  const paid = active.filter((item) => item.kind === 'paid' && item.startOn <= today);
  const estimates = paid.reduce((sum, item) => sum + (item.priceMinor ?? 0) / item.cycleMonths, 0);
  const matched = subscriptions.filter((item) => item.name.toLowerCase().includes(search));
  const calendarItems = new Map(matched.map((item) => [item.id, item]));
  const visible = matched.filter((item) => Boolean(item.cancelledOn) === archived).sort((a, b) => {
    const urgent = Number(isSubscriptionDue(b, today)) - Number(isSubscriptionDue(a, today));
    const dateOrder = compareSubscriptionDates(a, b);
    return urgent || (archived ? -dateOrder : dateOrder) || a.name.localeCompare(b.name);
  });
  const details = subscriptions.find((item) => item.id === detailsId);
  const calendarMonth = month ?? today.slice(0, 7);
  const selected = selectedDay?.startsWith(calendarMonth + '-') ? selectedDay : today.startsWith(calendarMonth + '-') ? today : calendarMonth + '-01';
  const closeEditor = () => {
    closeModal('addSubscription');
    setEdit(null);
  };
  const refresh = () => qc.invalidateQueries({ queryKey: subscriptionsQueryKey });

  return (
    <>
      <div className={animateEntrance ? 'subscriptions-view mode-enter' : 'subscriptions-view'}>
        <dl className="subscription-summary">
          <div><dt>Active paid</dt><dd>{paid.length}</dd></div>
          <div><dt>Trials</dt><dd>{active.filter((item) => item.kind === 'trial').length}</dd></div>
          <div><dt>Monthly equivalent</dt><dd>{priceText(Math.round(estimates))}</dd></div>
        </dl>
        {query.isError && <Callout tone="danger" title="Could not refresh subscriptions."><Button icon="refresh" onClick={() => void query.refetch()}>Retry</Button></Callout>}
        {view === 'list' ? (
          <>
            {(archived || subscriptions.length > active.length) && <div className="subscription-list-actions">
              <Button size="sm" aria-pressed={archived} onClick={() => setArchived(!archived)}>{archived ? 'Show active' : 'Show archived'}</Button>
            </div>}
            {visible.length ? <SubscriptionList items={visible} archived={archived} today={today} onOpen={setDetailsId} /> : (
              <div className="subscriptions-panel subscription-empty">
                <Icon name="calendar-repeat" />
                <h2>{search ? 'No matching subscriptions' : archived ? 'No archived subscriptions' : 'No active subscriptions'}</h2>
              </div>
            )}
          </>
        ) : <SubscriptionCalendar month={calendarMonth} today={today} selected={selected}
          loading={query.isFetching && data.month !== calendarMonth}
          events={data.month === calendarMonth ? data.events : []}
          items={calendarItems} onSelect={setSelectedDay} onOpen={setDetailsId}
          onMonth={setMonth} onToday={() => { setMonth(null); setSelectedDay(today); }}
        />}
      </div>
      {/* The entrance transform would make fixed dialog backdrops relative to the list. */}
      {details && <SubscriptionDetails key={details.id} item={details} demo={Boolean(demo)} onClose={() => setDetailsId(null)}
        onEdit={(keep) => { setDetailsId(null); setEdit({ item: details, keep }); }}
        onArchive={async () => { await refresh(); setDetailsId(null); }}
      />}
      {!demo && (addOpen || edit) && <SubscriptionEditor today={today} item={edit?.item} keep={Boolean(edit?.keep)}
        onClose={closeEditor} onSaved={() => { closeEditor(); void refresh(); }}
      />}
    </>
  );
}
