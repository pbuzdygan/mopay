import { useState } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { Api, ApiError } from '../../api';
import { useAppStore } from '../../store';
import { Button, Callout, Dialog, Icon, Select } from '../ui';
import { SubscriptionEditor } from './SubscriptionEditor';
import { SubscriptionCalendar } from './SubscriptionCalendar';
import { compareSubscriptionDates, cycles, downloadCancellation, formatDay, isSubscriptionDue, priceText, subscriptionsQueryKey, type Subscription, type SubscriptionCurrency, type SubscriptionData } from './model';

const sortColumns = [
  { key: 'name', label: 'Subscription', ascending: 'A to Z', descending: 'Z to A', value: (item: Subscription) => item.name },
  { key: 'cycle', label: 'Cycle', ascending: 'shortest first', descending: 'longest first', value: (item: Subscription) => item.cycleMonths },
  { key: 'price', label: 'Price per cycle', ascending: 'lowest first', descending: 'highest first', value: (item: Subscription) => item.priceMinor },
  { key: 'action', label: 'Next action', ascending: 'earliest first', descending: 'latest first', value: (item: Subscription) => item.nextAction.date },
] as const;
type SortKey = typeof sortColumns[number]['key'];
type SubscriptionSort = { key: SortKey; direction: 'ascending' | 'descending' };
type SubscriptionAction = 'archive' | 'delete';
const sortDirections = ['ascending', 'descending'] as const;
const sortOptions = sortColumns.flatMap(column => sortDirections.map(direction => ({
  key: column.key, direction, value: `${column.key}-${direction}`, label: `${column.label}, ${column[direction]}`,
})));

function actionText(item: Subscription) {
  const { kind, date } = item.nextAction;
  if (!date) return 'No charge scheduled';
  const label = {
    cancelled: 'Cancelled', review: 'Review overdue', cancel: 'Cancel by',
    charge: item.kind === 'trial' ? 'Possible first charge' : 'Planned charge',
  }[kind];
  return `${label} · ${formatDay(date)}`;
}

function SubscriptionDetails({ item, demo, onClose, onEdit, onChanged }: {
  item: Subscription;
  demo: boolean;
  onClose: () => void;
  onEdit: (keep: boolean) => void;
  onChanged: (action: SubscriptionAction) => Promise<void>;
}) {
  const [confirm, setConfirm] = useState<SubscriptionAction | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const active = !item.cancelledOn;

  function chooseAction(action: typeof confirm) {
    setError('');
    setConfirm(action);
  }

  async function applyAction() {
    if (!confirm || saving) return;
    setSaving(true);
    setError('');
    try {
      if (confirm === 'delete') await Api.subscriptions.remove(item.id);
      else await Api.subscriptions.archive(item.id);
    } catch (err) {
      if (!(confirm === 'delete' && err instanceof ApiError && err.status === 404)) {
        setError(`Could not ${confirm} this subscription. Try again.`);
        setSaving(false);
        return;
      }
    }
    await onChanged(confirm);
  }

  return (
    <Dialog open title={item.name} mobileAlign="bottom" size="sm" onClose={onClose} dismissible={!saving}>
      <div className="subscription-details">
        <p className="subscription-details-status">{actionText(item)}</p>
        <dl>
          <div><dt>Type</dt><dd>{item.kind === 'trial' ? 'Trial' : 'Paid subscription'}</dd></div>
          <div><dt>Billing cycle</dt><dd>{cycles[item.cycleMonths]}</dd></div>
          <div><dt>{item.kind === 'trial' ? 'Price after trial' : 'Price per cycle'}</dt><dd>{priceText(item.priceMinor, item.currency)}</dd></div>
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
        {!demo && (confirm ? (
          <>
            {confirm === 'delete' ? (
              <Callout tone="warning" title="Delete this subscription?">
                Remove it and its scheduled events from Mopay. Manage cancellation with the provider separately.
              </Callout>
            ) : (
              <Callout>Confirm that you cancelled with the provider. Mopay will archive this subscription and clear future scheduled events.</Callout>
            )}
            <div className="subscription-dialog-actions">
              <Button onClick={() => chooseAction(null)} disabled={saving}>Back</Button>
              <Button variant="danger" loading={saving} onClick={() => void applyAction()}>
                {confirm === 'delete' ? 'Delete permanently' : 'Archive subscription'}
              </Button>
            </div>
          </>
        ) : (
          <div className="subscription-dialog-actions">
            <Button className="subscription-delete-action" variant="ghost" icon="trash" onClick={() => chooseAction('delete')}>
              Delete
            </Button>
            {active && <>
              <Button variant="ghost" icon="calendar-cancel" onClick={() => chooseAction('archive')}>Mark cancelled</Button>
              <Button icon="edit" onClick={() => onEdit(false)}>Edit</Button>
              {item.kind === 'trial' && <Button variant="primary" icon="check" onClick={() => onEdit(true)}>Keep subscription</Button>}
            </>}
          </div>
        ))}
      </div>
    </Dialog>
  );
}

function SubscriptionList({ items, archived, today, sort, onSortChange, onOpen }: {
  items: Subscription[]; archived: boolean; today: string; sort: SubscriptionSort | null;
  onSortChange: (sort: SubscriptionSort | null) => void; onOpen: (id: number) => void;
}) {
  return (
    <section className="subscriptions-panel" aria-label={archived ? 'Archived subscriptions' : 'Active subscriptions'}>
      <div className="subscription-list-head" role="group" aria-label="Sort subscriptions">
        {sortColumns.map(({ key, label }) => {
          const direction = sort?.key === key ? sort.direction : null;
          return (
            <button type="button" className="subscription-sort-column" aria-pressed={direction !== null} key={key}
              onClick={() => onSortChange(direction === 'descending' ? null : {
                key, direction: direction === 'ascending' ? 'descending' : 'ascending',
              })}>
              {label}
              {direction && <span className="sr-only">, {direction}</span>}
              <Icon name={direction ? 'chevron-down' : 'arrows-sort'} size="sm"
                className={direction === 'ascending' ? 'subscription-sort-ascending' : undefined} />
            </button>
          );
        })}
      </div>
      <ul className="subscription-list">
        {items.map((item) => (
          <li key={item.id}>
            <button type="button" className="subscription-row" onClick={() => onOpen(item.id)}>
              <span className="subscription-name"><strong>{item.name}</strong>{item.kind === 'trial' && <small>Trial</small>}</span>
              <span className="subscription-cycle">{cycles[item.cycleMonths]}</span>
              <span className="subscription-price">
                {priceText(item.priceMinor, item.currency)}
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
  const [sort, setSort] = useState<SubscriptionSort | null>(null);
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
  const estimates = new Map<SubscriptionCurrency, number>();
  const monthsPerYear = 12;
  for (const { currency, priceMinor, cycleMonths } of paid) {
    if (priceMinor === null) continue;
    // Sum annualized integer amounts so rounding happens once per currency.
    estimates.set(currency, (estimates.get(currency) ?? 0) + priceMinor * (monthsPerYear / cycleMonths));
  }
  const monthlyTotals = [...estimates].sort(([first], [second]) => first.localeCompare(second));
  const matched = subscriptions.filter((item) => item.name.toLowerCase().includes(search));
  const calendarItems = new Map(matched.map((item) => [item.id, item]));
  const sortColumn = sortColumns.find(column => column.key === sort?.key);
  const visible = matched.filter((item) => Boolean(item.cancelledOn) === archived).sort((a, b) => {
    if (sort && sortColumn) {
      const first = sortColumn.value(a);
      const second = sortColumn.value(b);
      if (first === null || second === null) {
        return Number(first === null) - Number(second === null) || a.name.localeCompare(b.name) || a.id - b.id;
      }
      if (sort.key === 'price' && a.currency !== b.currency) return a.currency.localeCompare(b.currency);
      const comparison = typeof first === 'number' && typeof second === 'number'
        ? first - second : String(first).localeCompare(String(second));
      return comparison * (sort.direction === 'ascending' ? 1 : -1) || a.name.localeCompare(b.name) || a.id - b.id;
    }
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
        <dl className={monthlyTotals.length > 1 ? 'subscription-summary has-multiple-currencies' : 'subscription-summary'}>
          <div><dt>Active paid</dt><dd>{paid.length}</dd></div>
          <div><dt>Trials</dt><dd>{active.filter((item) => item.kind === 'trial').length}</dd></div>
          <div className="subscription-monthly-total">
            <dt>Monthly equivalent</dt>
            <dd>
              {monthlyTotals.length ? monthlyTotals.map(([currency, annualTotal]) => (
                <span key={currency}>{priceText(Math.round(annualTotal / monthsPerYear), currency)}</span>
              )) : '—'}
            </dd>
          </div>
        </dl>
        {query.isError && <Callout tone="danger" title="Could not refresh subscriptions."><Button icon="refresh" onClick={() => void query.refetch()}>Retry</Button></Callout>}
        {view === 'list' ? (
          <>
            <div className="subscription-list-actions">
              {visible.length > 0 && <Select label="Sort by" className="subscription-sort-mobile"
                value={sort ? `${sort.key}-${sort.direction}` : ''}
                onChange={(event) => {
                  const value = event.target.value;
                  setSort(sortOptions.find(option => option.value === value) ?? null);
                }}>
                <option value="">Priority</option>
                {sortOptions.map(option => <option value={option.value} key={option.value}>{option.label}</option>)}
              </Select>}
              {(archived || subscriptions.length > active.length) && (
                <Button size="sm" aria-pressed={archived} onClick={() => setArchived(!archived)}>{archived ? 'Show active' : 'Show archived'}</Button>
              )}
            </div>
            {visible.length ? <SubscriptionList items={visible} archived={archived} today={today}
              sort={sort} onSortChange={setSort} onOpen={setDetailsId} /> : (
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
        onChanged={async (action) => {
          if (action === 'delete') {
            await qc.cancelQueries({ queryKey: subscriptionsQueryKey });
            qc.setQueriesData<SubscriptionData>({ queryKey: subscriptionsQueryKey }, (cached) => cached && ({
              ...cached,
              subscriptions: cached.subscriptions.filter(item => item.id !== details.id),
              events: cached.events.filter(event => event.subscriptionId !== details.id),
            }));
            setDetailsId(null);
            void refresh();
            return;
          }
          await refresh();
          setDetailsId(null);
        }}
      />}
      {!demo && (addOpen || edit) && <SubscriptionEditor today={today} item={edit?.item} keep={Boolean(edit?.keep)}
        onClose={closeEditor} onSaved={() => { closeEditor(); void refresh(); }}
      />}
    </>
  );
}
