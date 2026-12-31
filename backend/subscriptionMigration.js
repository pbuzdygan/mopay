export function migrateSubscriptionCurrencies(db, schema) {
  db.transaction(() => {
    const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'subscriptions'").get();
    if (!/CHECK\s*\(\s*currency\s*=\s*'PLN'\s*\)/i.test(table.sql)) return;

    // Keep the high-water mark even if the last subscription was deleted.
    const sequence = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'subscriptions'").get()?.seq ?? 0;
    db.exec('ALTER TABLE subscriptions RENAME TO legacy_subscriptions');
    db.exec(schema);
    db.exec(`
      INSERT INTO subscriptions (id, name, kind, cycle_months, price_minor, currency, start_on, first_charge_on,
        trial_ends_on, cancel_by, manage_url, notes, cancelled_on)
      SELECT id, name, kind, cycle_months, price_minor, currency, start_on, first_charge_on,
        trial_ends_on, cancel_by, manage_url, notes, cancelled_on FROM legacy_subscriptions;
      DROP TABLE legacy_subscriptions;
    `);
    db.prepare("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'subscriptions'").run(sequence);
  }).immediate();
}
