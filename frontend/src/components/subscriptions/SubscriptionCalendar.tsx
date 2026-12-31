import { Button, IconButton } from '../ui';
import { calendarDays, eventLabels, formatDay, formatMonth, offsetMonth, priceText, type Subscription, type SubscriptionEvent } from './model';

const weekDays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

type Props = {
  month: string;
  today: string;
  selected: string;
  loading: boolean;
  events: SubscriptionEvent[];
  items: Map<number, Subscription>;
  onSelect: (date: string) => void;
  onMonth: (month: string | null) => void;
  onOpen: (id: number) => void;
  onToday: () => void;
};

export function SubscriptionCalendar({ month, today, selected, loading, events, items, onSelect, onMonth, onOpen, onToday }: Props) {
  const byDay = new Map<string, SubscriptionEvent[]>();
  for (const event of events) {
    if (!items.has(event.subscriptionId)) continue;
    const existing = byDay.get(event.date);
    if (existing) existing.push(event);
    else byDay.set(event.date, [event]);
  }
  const agenda = byDay.get(selected) ?? [];
  const closeToBoundary = month === '1000-01' || month === '9999-12';

  return (
    <section className="subscriptions-panel subscription-calendar" aria-label="Subscription calendar" aria-busy={loading}>
      <header className="subscription-calendar-head">
        <h2 aria-live="polite">{formatMonth(month)}</h2>
        <div className="subscription-calendar-controls">
          <IconButton icon="chevron-left" label="Previous month" disabled={closeToBoundary && month === '1000-01'} onClick={() => onMonth(offsetMonth(month, -1))} />
          <Button onClick={onToday}>Today</Button>
          <IconButton icon="chevron-right" label="Next month" disabled={closeToBoundary && month === '9999-12'} onClick={() => onMonth(offsetMonth(month, 1))} />
        </div>
      </header>
      <div className="subscription-week" aria-hidden="true">{weekDays.map((day) => <span key={day}>{day}</span>)}</div>
      <div className="subscription-days" role="group" aria-label="Days of the month">
        {calendarDays(month).map((date, index) => {
          if (!date) return <span key={`blank-${index}`} aria-hidden="true" />;
          const daily = byDay.get(date) ?? [];
          const labels = daily.map((event) => `${eventLabels[event.kind]} ${items.get(event.subscriptionId)?.name}`);
          return (
            <button type="button" key={date} aria-pressed={selected === date}
              aria-current={date === today ? 'date' : undefined}
              aria-label={[formatDay(date), ...labels].join(', ')} onClick={() => onSelect(date)}
            >
              <span className="subscription-day-number">{Number(date.slice(-2))}</span>
              <span className="subscription-day-events" aria-hidden="true">
                {daily.slice(0, 2).map((event) => (
                  <span key={`${event.subscriptionId}-${event.kind}`} className={`subscription-event-mark is-${event.kind}`}>
                    <span>{items.get(event.subscriptionId)?.name}</span>
                  </span>
                ))}
                {daily.length > 2 && <small className="subscription-day-more">+{daily.length - 2}</small>}
              </span>
            </button>
          );
        })}
      </div>
      <div className="subscription-legend">
        <span><i className="subscription-event-mark is-cancel" />Cancel by</span>
        <span><i className="subscription-event-mark is-trial-end" />Trial ends</span>
        <span><i className="subscription-event-mark" />Charges</span>
      </div>
      <div className="subscription-agenda" aria-live="polite">
        <h3>{formatDay(selected)}</h3>
        {agenda.length ? (
          <ul>{agenda.map((event) => {
            const item = items.get(event.subscriptionId)!;
            const hasPrice = event.kind === 'charge' || event.kind === 'possible-charge';
            return <li key={`${event.subscriptionId}-${event.kind}`}>
              <button type="button" className="subscription-agenda-item" onClick={() => onOpen(item.id)}>
                <strong>{item.name}</strong>
                <span className={event.kind === 'cancel' ? 'subscription-warning' : undefined}>
                  {eventLabels[event.kind]}{hasPrice && ` · ${priceText(item.priceMinor, item.currency)}`}
                </span>
              </button>
            </li>;
          })}</ul>
        ) : <p>{loading ? 'Loading events…' : 'No events on this day.'}</p>}
      </div>
    </section>
  );
}
