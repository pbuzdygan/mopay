import { useAppStore } from '../../store';
import { Icon } from '../ui';
import { compareSubscriptionDates, formatDay, isSubscriptionDue, priceText, type SubscriptionData } from './model';

const VISIBLE_LIMIT = 2;

export function OverviewSubscriptionAlerts({ data }: { data: SubscriptionData | undefined }) {
  const openSubscriptions = useAppStore((state) => state.openSubscriptions);
  if (!data) return null;

  const due = data.subscriptions.filter(item => isSubscriptionDue(item, data.today)).sort(compareSubscriptionDates);
  if (!due.length) return null;

  return (
    <section className="overview-card overview-subscription-alerts" aria-labelledby="overview-subscription-alerts-heading">
      <header className="overview-subscription-header">
        <h2 id="overview-subscription-alerts-heading"><Icon name="calendar-repeat" />Subscriptions to review</h2>
        {due.length > VISIBLE_LIMIT && (
          <button type="button" className="overview-link" onClick={() => openSubscriptions()}>
            See all <Icon name="chevron-right" size="sm" />
          </button>
        )}
      </header>
      <ul className="overview-subscription-list">
        {due.slice(0, VISIBLE_LIMIT).map((item) => {
          const { kind, date } = item.nextAction;
          const overdue = kind === 'review';
          const label = overdue ? 'Overdue' : 'Cancel by';
          return (
            <li key={item.id}>
              <button type="button" className="overview-subscription-row" onClick={() => openSubscriptions(item.id)}>
                <span>
                  <strong>{item.name}</strong>
                  <small className={overdue ? 'is-overdue' : 'is-due'}>{label}{date ? ` · ${formatDay(date)}` : ''}</small>
                </span>
                {item.priceMinor !== null && (
                  <span className="overview-subscription-cost">
                    <strong>{priceText(item.priceMinor, item.currency)}</strong>
                    <small>{item.kind === 'trial' ? 'Possible charge' : 'Renewal price'}</small>
                  </span>
                )}
                <Icon name="chevron-right" size="sm" className="overview-subscription-chevron" />
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
