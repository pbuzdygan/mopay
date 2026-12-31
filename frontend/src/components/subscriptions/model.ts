export type SubscriptionView = 'list' | 'calendar';
export type CycleMonths = 1 | 3 | 12;

export const subscriptionCurrencies = [
  'USD', 'EUR', 'GBP', 'JPY', 'CNY', 'CAD', 'AUD', 'CHF', 'PLN', 'INR',
  'HKD', 'SGD', 'SEK', 'NOK', 'DKK', 'NZD', 'MXN', 'BRL', 'ZAR', 'CZK',
] as const;
export type SubscriptionCurrency = typeof subscriptionCurrencies[number];
export const isSubscriptionCurrency = (value: string): value is SubscriptionCurrency =>
  subscriptionCurrencies.some(currency => currency === value);
export const subscriptionPriceScale = (currency: SubscriptionCurrency) => currency === 'JPY' ? 1 : 100;

export type SubscriptionInput = {
  name: string;
  kind: 'paid' | 'trial';
  cycleMonths: CycleMonths;
  priceMinor: number | null;
  currency: SubscriptionCurrency;
  startOn: string;
  firstChargeOn: string | null;
  trialEndsOn: string | null;
  cancelBy: string | null;
  manageUrl: string | null;
  notes: string;
};

export type Subscription = SubscriptionInput & {
  id: number;
  cancelledOn: string | null;
  nextAction: { kind: 'cancelled' | 'review' | 'cancel' | 'charge'; date: string | null };
};

export type SubscriptionEvent = { subscriptionId: number; kind: 'cancel' | 'trial-end' | 'possible-charge' | 'charge'; date: string };
export type SubscriptionData = { today: string; month: string; subscriptions: Subscription[]; events: SubscriptionEvent[] };
export const subscriptionsQueryKey = ['subscriptions'] as const;

export const cycles: Record<CycleMonths, string> = { 1: 'Monthly', 3: 'Quarterly', 12: 'Yearly' };
export const eventLabels: Record<SubscriptionEvent['kind'], string> = {
  cancel: 'Cancel by', 'trial-end': 'Trial ends', 'possible-charge': 'Possible first charge', charge: 'Planned charge',
};

const priceFormatters = new Map<SubscriptionCurrency, Intl.NumberFormat>();
export function priceText(minor: number | null, currency: SubscriptionCurrency) {
  if (minor === null) return 'Unknown';
  let formatter = priceFormatters.get(currency);
  if (!formatter) {
    formatter = new Intl.NumberFormat('pl-PL', {
      style: 'currency', currency, currencyDisplay: 'code',
    });
    priceFormatters.set(currency, formatter);
  }
  return formatter.format(minor / subscriptionPriceScale(currency));
}
const dayFormatter = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const monthFormatter = new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
export const formatDay = (day: string) => dayFormatter.format(new Date(day));
export const formatMonth = (month: string) => monthFormatter.format(new Date(month + '-01'));

export function offsetDay(day: string, offset: number) {
  const date = new Date(day);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

export function isSubscriptionDue(item: Subscription, today: string) {
  const { kind, date } = item.nextAction;
  return kind === 'review' || (kind === 'cancel' && date !== null && date <= offsetDay(today, 7));
}

export function compareSubscriptionDates(a: Subscription, b: Subscription) {
  return (a.nextAction.date ?? '9999-12-31').localeCompare(b.nextAction.date ?? '9999-12-31');
}

export function offsetMonth(month: string, offset: number) {
  const date = new Date(month + '-01');
  date.setUTCMonth(date.getUTCMonth() + offset);
  return date.toISOString().slice(0, 7);
}

export function calendarDays(month: string) {
  const first = month + '-01';
  const padding = (new Date(first).getUTCDay() + 6) % 7;
  const [year, part] = month.split('-').map(Number);
  const count = new Date(Date.UTC(year, part, 0)).getUTCDate();
  return Array.from({ length: Math.ceil((padding + count) / 7) * 7 }, (_, index) =>
    index < padding || index >= padding + count ? null : offsetDay(first, index - padding));
}

function foldCalendarLine(line: string) {
  const encoder = new TextEncoder();
  const parts: string[] = [];
  let chunk = '';
  let length = 0;
  for (const char of line) {
    const bytes = encoder.encode(char).length;
    if (length + bytes > 75) {
      parts.push(chunk);
      chunk = ' ';
      length = 1;
    }
    chunk += char;
    length += bytes;
  }
  return [...parts, chunk].join('\r\n');
}

export function downloadCancellation(item: Subscription) {
  if (!item.cancelBy) return;
  const day = item.cancelBy.replaceAll('-', '');
  const title = item.name.replace(/[\\,;]/g, '\\$&').replace(/[\r\n]+/g, '\\n');
  const timestamp = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '');
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Mopay//Subscriptions//EN', 'BEGIN:VEVENT',
    `UID:cancel-${item.id}-${day}@${window.location.host}`, `DTSTAMP:${timestamp}`,
    `DTSTART;VALUE=DATE:${day}`, `SUMMARY:Cancel by - ${title}`, 'END:VEVENT', 'END:VCALENDAR',
  ];
  const href = URL.createObjectURL(new Blob([lines.map(foldCalendarLine).join('\r\n') + '\r\n'], { type: 'text/calendar;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = href;
  link.download = 'mopay-cancellation.ics';
  link.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}
