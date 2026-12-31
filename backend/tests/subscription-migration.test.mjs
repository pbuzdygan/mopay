import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { migrateSubscriptionCurrencies } from '../subscriptionMigration.js';

test('PLN-only subscriptions migrate without changing stored prices or reusing deleted IDs', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
  db.exec(schema.replace(/CHECK\(currency IN \([\s\S]*?\)\)/, "CHECK(currency = 'PLN')"));
  db.exec(`
    INSERT INTO subscriptions (id, name, kind, cycle_months, price_minor, start_on, notes, cancelled_on)
    VALUES (5, 'Legacy', 'paid', 12, 'enc:fixture', '2026-01-01', 'Fixture', '2026-04-01'),
           (10, 'Deleted', 'trial', 1, NULL, '2026-01-01', '', NULL);
    DELETE FROM subscriptions WHERE id = 10;
  `);
  const list = () => db.prepare('SELECT * FROM subscriptions ORDER BY id').all();
  const before = list();
  const insert = db.prepare(`INSERT INTO subscriptions (name, kind, cycle_months, currency, start_on, notes)
    VALUES ('New', 'trial', 1, ?, '2026-01-01', '')`);
  assert.throws(() => insert.run('EUR'), { code: 'SQLITE_CONSTRAINT_CHECK' });

  migrateSubscriptionCurrencies(db, schema);
  assert.deepEqual(list(), before);
  assert.equal(insert.run('EUR').lastInsertRowid, 11);
  assert.throws(() => insert.run('XYZ'), { code: 'SQLITE_CONSTRAINT_CHECK' });
  const migrated = list();
  migrateSubscriptionCurrencies(db, schema);
  assert.deepEqual(list(), migrated);
  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
});
