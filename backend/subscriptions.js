import { Router } from 'express';
import { decryptToNumber, encryptNumber } from './encryption.js';

const zone = 'Europe/Warsaw';
const dateFormatter = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
export const subscriptionToday = (now = new Date()) => dateFormatter.format(now);
const MAX_SUBSCRIPTIONS = 500;
const MAX_PRICE_MINOR = 100_000_000;

const iso = (date) => date.toISOString().slice(0, 10);
const validDate = (value) => {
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

function nextCharge(item, today) {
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

export function nextAction(item, today) {
  if (item.cancelledOn) return { kind: 'cancelled', date: item.cancelledOn };
  if (item.cancelBy && item.cancelBy < today) return { kind: 'review', date: item.cancelBy };
  const charge = nextCharge(item, today);
  if (item.kind === 'trial' && item.firstChargeOn && !charge) return { kind: 'review', date: item.firstChargeOn };
  if (item.cancelBy && (!charge || item.cancelBy <= charge)) return { kind: 'cancel', date: item.cancelBy };
  return { kind: 'charge', date: charge };
}

function monthEvents(items, month) {
  return items.flatMap((item) => {
    const prefix = month + '-';
    const charge = chargeInMonth(item, month);
    const trialEnds = item.trialEndsOn !== charge ? item.trialEndsOn : null;
    return [
      ['cancel', item.cancelBy],
      ['trial-end', trialEnds],
      [item.kind === 'trial' ? 'possible-charge' : 'charge', charge],
    ].filter(([, date]) => date?.startsWith(prefix) && (!item.cancelledOn || date < item.cancelledOn))
      .map(([kind, date]) => ({ subscriptionId: item.id, kind, date }));
  }).sort((a, b) => a.date.localeCompare(b.date) || a.subscriptionId - b.subscriptionId);
}

function parseSubscription(body, today, previous) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Invalid subscription' };
  const { kind, cycleMonths, priceMinor = null, startOn, firstChargeOn = null, trialEndsOn = null, cancelBy = null, manageUrl = null, notes = '' } = body;
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) return { error: 'Enter a name of up to 80 characters.' };
  if (!['paid', 'trial'].includes(kind) || ![1, 3, 12].includes(cycleMonths)) return { error: 'Choose a subscription type and billing cycle.' };
  if ((kind === 'paid' && priceMinor === null) ||
      (priceMinor !== null && (!Number.isSafeInteger(priceMinor) || priceMinor < 0 || priceMinor > MAX_PRICE_MINOR))) {
    return { error: 'Enter a price between 0 and 1,000,000 PLN with up to two decimal places.' };
  }
  if (!validDate(startOn) || [firstChargeOn, trialEndsOn, cancelBy].some(date => date !== null && !validDate(date))) {
    return { error: 'Enter valid calendar dates.' };
  }
  if ([firstChargeOn, trialEndsOn, cancelBy].some(date => date !== null && date < startOn)) return { error: 'Dates must be on or after the start date.' };
  if (kind === 'paid') {
    if (!firstChargeOn || trialEndsOn) return { error: 'A paid subscription needs a first charge date.' };
    const sameSchedule = previous?.kind === kind && previous?.cancel_by === cancelBy &&
      previous?.cycle_months === cycleMonths && previous?.first_charge_on === firstChargeOn;
    const renewal = nextCharge({ kind, cycleMonths, firstChargeOn }, today);
    if (cancelBy && !sameSchedule && (!renewal || cancelBy > renewal)) {
      return { error: 'The cancellation deadline must be on or before the next charge.' };
    }
  } else {
    if (!cancelBy) return { error: 'Enter the trial cancellation deadline.' };
    if ((firstChargeOn && (firstChargeOn < cancelBy || (trialEndsOn && firstChargeOn < trialEndsOn))) ||
        (trialEndsOn && trialEndsOn < cancelBy)) {
      return { error: 'The cancellation deadline must be on or before the trial end and first possible charge.' };
    }
  }
  if (typeof notes !== 'string' || notes.length > 500) return { error: 'Notes can contain up to 500 characters.' };
  let url = null;
  if (manageUrl !== null) {
    if (typeof manageUrl !== 'string' || !manageUrl || manageUrl.length > 1000 || /[\u0000-\u001f\u007f]/.test(manageUrl)) return { error: 'Enter a valid management link.' };
    try { url = new URL(manageUrl); } catch { return { error: 'Enter a valid management link.' }; }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 1000) {
      return { error: 'Use an HTTP or HTTPS link without credentials (up to 1,000 characters).' };
    }
  }
  return { value: { name, kind, cycleMonths, priceMinor: encryptNumber(priceMinor), startOn, firstChargeOn, trialEndsOn, cancelBy, manageUrl: url?.href ?? null, notes: notes.trim() } };
}

function serialize(row) {
  return {
    id: row.id, name: row.name, kind: row.kind, cycleMonths: row.cycle_months,
    priceMinor: row.price_minor === null ? null : decryptToNumber(row.price_minor), currency: row.currency,
    startOn: row.start_on, firstChargeOn: row.first_charge_on, trialEndsOn: row.trial_ends_on,
    cancelBy: row.cancel_by, manageUrl: row.manage_url, notes: row.notes, cancelledOn: row.cancelled_on,
  };
}

export function subscriptionsRouter(db, guardKeyMismatch) {
  const router = Router();
  router.use((_req, res, next) => {
    if (!guardKeyMismatch(res)) next();
  });
  const list = db.prepare('SELECT * FROM subscriptions ORDER BY id');
  const get = db.prepare('SELECT * FROM subscriptions WHERE id = ?');
  const count = db.prepare('SELECT COUNT(*) AS count FROM subscriptions');
  const insert = db.prepare(`INSERT INTO subscriptions
    (name, kind, cycle_months, price_minor, start_on, first_charge_on, trial_ends_on, cancel_by, manage_url, notes)
    VALUES (@name, @kind, @cycleMonths, @priceMinor, @startOn, @firstChargeOn, @trialEndsOn, @cancelBy, @manageUrl, @notes)`);
  const update = db.prepare(`UPDATE subscriptions
    SET name=@name, kind=@kind, cycle_months=@cycleMonths, price_minor=@priceMinor, start_on=@startOn,
        first_charge_on=@firstChargeOn, trial_ends_on=@trialEndsOn, cancel_by=@cancelBy, manage_url=@manageUrl, notes=@notes
    WHERE id=@id AND cancelled_on IS NULL`);
  const create = db.transaction((value) => count.get().count >= MAX_SUBSCRIPTIONS ? null : insert.run(value).lastInsertRowid);
  const archive = db.prepare('UPDATE subscriptions SET cancelled_on=COALESCE(cancelled_on, ?) WHERE id=?');

  router.param('id', (req, res, next, value) => {
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) return res.status(400).json({ error: 'Invalid subscription ID' });
    next();
  });
  router.get('/', (req, res) => {
    const today = subscriptionToday();
    const month = req.query.month ?? today.slice(0, 7);
    if (typeof month !== 'string' || !/^\d{4}-\d{2}$/.test(month) || !validDate(month + '-01')) {
      return res.status(400).json({ error: 'Invalid calendar month' });
    }
    const subscriptions = list.all().map(serialize);
    res.json({
      today, month,
      subscriptions: subscriptions.map(item => ({ ...item, nextAction: nextAction(item, today) })),
      events: monthEvents(subscriptions, month),
    });
  });
  router.post('/', (req, res) => {
    const parsed = parseSubscription(req.body, subscriptionToday());
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const id = create.immediate(parsed.value);
    if (id === null) return res.status(409).json({ error: 'The subscription limit has been reached.' });
    res.status(201).json({ id });
  });
  router.patch('/:id', (req, res) => {
    const id = Number(req.params.id);
    const current = get.get(id);
    if (!current) return res.status(404).json({ error: 'Subscription not found' });
    if (current.cancelled_on) return res.status(409).json({ error: 'This subscription is archived.' });
    const parsed = parseSubscription(req.body, subscriptionToday(), current);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    if (!update.run({ ...parsed.value, id }).changes) return res.status(409).json({ error: 'This subscription is archived.' });
    res.json({ ok: true });
  });
  router.post('/:id/archive', (req, res) => {
    if (!archive.run(subscriptionToday(), Number(req.params.id)).changes) return res.status(404).json({ error: 'Subscription not found' });
    res.json({ ok: true });
  });
  return router;
}
