import { useAppStore } from '../../store';
import { IconButton, Segmented } from '../ui';
import type { SubscriptionView } from './model';

export function SubscriptionViewSwitch({ compact = false }: { compact?: boolean }) {
  const view = useAppStore((s) => s.subscriptionView);
  const setView = useAppStore((s) => s.setSubscriptionView);
  if (compact) {
    const showCalendar = view === 'list';
    return <IconButton
      icon={showCalendar ? 'calendar-month' : 'list'}
      label={showCalendar ? 'Show calendar' : 'Show list'}
      tooltip={false}
      onClick={() => setView(showCalendar ? 'calendar' : 'list')}
    />;
  }
  return <Segmented<SubscriptionView>
    label="Subscription view"
    value={view}
    onChange={setView}
    options={[{ value: 'list', label: 'List', icon: 'list' }, { value: 'calendar', label: 'Calendar', icon: 'calendar-month' }]}
  />;
}
