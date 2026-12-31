const zone = 'Europe/Warsaw';
const dateFormatter = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
export const subscriptionToday = (now = new Date()) => dateFormatter.format(now);
export const MAX_SUBSCRIPTIONS = 500;
const MAX_PRICE = 1_000_000;
const currencies = new Set([
  'USD', 'EUR', 'GBP', 'JPY', 'CNY', 'CAD', 'AUD', 'CHF', 'PLN', 'INR',
  'HKD', 'SGD', 'SEK', 'NOK', 'DKK', 'NZD', 'MXN', 'BRL', 'ZAR', 'CZK',
]);
export const subscriptionPriceScale = (currency) => currency === 'JPY' ? 1 : 100;

const iso = (date) => date.toISOString().slice(0, 10);
export const validDate = (value) => {
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && iso(date) === value;
};
const shiftMonth = (month, offset) => {
  const date = new Date(month + '-01T00:00:00Z');
  date.setUTCMonth(date.getUTCMonth() + offset);
  return date.getUTCFullYear() > 9999 ? null : iso(date).slice(0, 7);
};

export function chargeInMonth({ kind, firstChargeOn, cycleMonths }, month) {
  if (!firstChargeOn) return null;
  if (kind === 'trial') return firstChargeOn.startsWith(month + '-') ? firstChargeOn : null;
  const [year, part] = month.split('-').map(Number);
  const [startYear, startMonth, day] = firstChargeOn.split('-').map(Number);
  const distance = (year - startYear) * 12 + part - startMonth;
  if (distance < 0 || distance % cycleMonths) return null;
  const lastDay = new Date(Date.UTC(year, part, 0)).getUTCDate();
  return month + '-' + String(Math.min(day, lastDay)).padStart(2, '0');
}

export function nextCharge(item, today) {
  if (!item.firstChargeOn || item.kind === 'trial') {
    return item.firstChargeOn >= today ? item.firstChargeOn : null;
  }
  const start = (item.firstChargeOn > today ? item.firstChargeOn : today).slice(0, 7);
  for (let offset = 0; offset <= item.cycleMonths; offset += 1) {
    const month = shiftMonth(start, offset);
    if (!month) break;
    const date = chargeInMonth(item, month);
    if (date && date >= today) return date;
  }
  return null;
}

export function parseSubscription(body, today, previous, { restore = false } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Invalid subscription' };
  const { kind, cycleMonths, priceMinor = null, startOn, firstChargeOn = null, trialEndsOn = null, cancelBy = null, manageUrl = null, notes = '' } = body;
  const { currency = previous?.currency ?? 'PLN' } = body;
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) return { field: 'name', error: 'Enter a name of up to 80 characters.' };
  if (!['paid', 'trial'].includes(kind)) return { field: 'kind', error: 'Choose a subscription type and billing cycle.' };
  if (![1, 3, 12].includes(cycleMonths)) return { field: 'cycleMonths', error: 'Choose a subscription type and billing cycle.' };
  if (!currencies.has(currency)) return { field: 'currency', error: 'Choose a supported currency.' };
  const scale = subscriptionPriceScale(currency);
  if ((kind === 'paid' && priceMinor === null) ||
      (priceMinor !== null && (!Number.isSafeInteger(priceMinor) || priceMinor < 0 || priceMinor > MAX_PRICE * scale))) {
    const precision = scale === 1 ? 'as a whole number' : 'with up to two decimal places';
    return { field: 'priceMinor', error: `Enter a price between 0 and 1,000,000 ${currency} ${precision}.` };
  }
  if (!validDate(startOn)) return { field: 'startOn', error: 'Enter valid calendar dates.' };
  for (const [field, date] of Object.entries({ firstChargeOn, trialEndsOn, cancelBy })) {
    if (date === null) continue;
    if (!validDate(date)) return { field, error: 'Enter valid calendar dates.' };
    if (date < startOn) return { field, error: 'Dates must be on or after the start date.' };
  }
  if (kind === 'paid') {
    if (trialEndsOn) return { field: 'trialEndsOn', error: 'Leave the trial end date blank for paid subscriptions.' };
    if (!firstChargeOn) return { field: 'firstChargeOn', error: 'A paid subscription needs a first charge date.' };
    const sameSchedule = previous?.kind === kind && previous?.cancel_by === cancelBy &&
      previous?.cycle_months === cycleMonths && previous?.first_charge_on === firstChargeOn;
    // A restore retains the saved deadline irrespective of when the workbook is opened.
    const renewal = restore ? null : nextCharge({ kind, cycleMonths, firstChargeOn }, today);
    if (!restore && cancelBy && !sameSchedule && (!renewal || cancelBy > renewal)) {
      return { field: 'cancelBy', error: 'The cancellation deadline must be on or before the next charge.' };
    }
  } else {
    if (!cancelBy) return { field: 'cancelBy', error: 'Enter the trial cancellation deadline.' };
    if ((firstChargeOn && (firstChargeOn < cancelBy || (trialEndsOn && firstChargeOn < trialEndsOn))) ||
        (trialEndsOn && trialEndsOn < cancelBy)) {
      return { field: 'cancelBy', error: 'The cancellation deadline must be on or before the trial end and first possible charge.' };
    }
  }
  if (typeof notes !== 'string' || notes.length > 500) return { field: 'notes', error: 'Notes can contain up to 500 characters.' };
  let url = null;
  if (manageUrl !== null) {
    if (typeof manageUrl !== 'string' || !manageUrl || manageUrl.length > 1000 || /[\u0000-\u001f\u007f]/.test(manageUrl)) return { field: 'manageUrl', error: 'Enter a valid management link.' };
    try { url = new URL(manageUrl); } catch { return { field: 'manageUrl', error: 'Enter a valid management link.' }; }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 1000) {
      return { field: 'manageUrl', error: 'Use an HTTP or HTTPS link without credentials (up to 1,000 characters).' };
    }
  }
  return { value: { name, kind, cycleMonths, priceMinor, currency, startOn, firstChargeOn, trialEndsOn, cancelBy, manageUrl: url?.href ?? null, notes: notes.trim() } };
}

