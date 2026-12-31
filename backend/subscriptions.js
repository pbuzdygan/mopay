import { Router } from 'express';
import { decryptToNumber, encryptNumber } from './encryption.js';

import {
  chargeInMonth, MAX_SUBSCRIPTIONS, nextCharge, parseSubscription, subscriptionToday, validDate,
} from './subscriptionInput.js';

export { chargeInMonth, subscriptionToday };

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

export function serializeSubscription(row) {
  return {
    id: row.id, name: row.name, kind: row.kind, cycleMonths: row.cycle_months,
    priceMinor: row.price_minor === null ? null : decryptToNumber(row.price_minor), currency: row.currency,
    startOn: row.start_on, firstChargeOn: row.first_charge_on, trialEndsOn: row.trial_ends_on,
    cancelBy: row.cancel_by, manageUrl: row.manage_url, notes: row.notes, cancelledOn: row.cancelled_on,
  };
}

export function prepareSubscriptionInsert(db) {
  const insert = db.prepare(`INSERT INTO subscriptions
    (name, kind, cycle_months, price_minor, currency, start_on, first_charge_on, trial_ends_on, cancel_by,
     manage_url, notes, cancelled_on)
    VALUES (@name, @kind, @cycleMonths, @priceMinor, @currency, @startOn, @firstChargeOn, @trialEndsOn, @cancelBy,
            @manageUrl, @notes, @cancelledOn)`);
  return ({ cancelledOn = null, ...value }) =>
    insert.run({ ...value, priceMinor: encryptNumber(value.priceMinor), cancelledOn });
}

export function subscriptionsRouter(db, guardKeyMismatch) {
  const router = Router();
  router.use((_req, res, next) => {
    if (!guardKeyMismatch(res)) next();
  });
  const list = db.prepare('SELECT * FROM subscriptions ORDER BY id');
  const get = db.prepare('SELECT * FROM subscriptions WHERE id = ?');
  const count = db.prepare('SELECT COUNT(*) AS count FROM subscriptions');
  const insert = prepareSubscriptionInsert(db);
  const update = db.prepare(`UPDATE subscriptions
    SET name=@name, kind=@kind, cycle_months=@cycleMonths, price_minor=@priceMinor, currency=@currency, start_on=@startOn,
        first_charge_on=@firstChargeOn, trial_ends_on=@trialEndsOn, cancel_by=@cancelBy, manage_url=@manageUrl, notes=@notes
    WHERE id=@id AND cancelled_on IS NULL`);
  const create = db.transaction((value) => count.get().count >= MAX_SUBSCRIPTIONS ? null : insert(value).lastInsertRowid);
  const archive = db.prepare('UPDATE subscriptions SET cancelled_on=COALESCE(cancelled_on, ?) WHERE id=?');
  const remove = db.prepare('DELETE FROM subscriptions WHERE id=?');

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
    const subscriptions = list.all().map(serializeSubscription);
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
    if (!update.run({ ...parsed.value, priceMinor: encryptNumber(parsed.value.priceMinor), id }).changes) return res.status(409).json({ error: 'This subscription is archived.' });
    res.json({ ok: true });
  });
  router.post('/:id/archive', (req, res) => {
    if (!archive.run(subscriptionToday(), Number(req.params.id)).changes) return res.status(404).json({ error: 'Subscription not found' });
    res.json({ ok: true });
  });
  router.delete('/:id', (req, res) => {
    if (!remove.run(Number(req.params.id)).changes) return res.status(404).json({ error: 'Subscription not found' });
    res.json({ ok: true });
  });
  return router;
}
