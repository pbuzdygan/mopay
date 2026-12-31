import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { migrateGlobalSavings } from '../savingsMigration.js';

function oldDatabase() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE years (id INTEGER PRIMARY KEY, year INTEGER UNIQUE NOT NULL);
    CREATE TABLE savings_goals (
      id INTEGER PRIMARY KEY AUTOINCREMENT, year_id INTEGER NOT NULL REFERENCES years(id),
      name TEXT NOT NULL, target_value REAL, sort_index INTEGER, created_at TEXT
    );
    CREATE INDEX idx_savings_goals_year ON savings_goals(year_id);
    CREATE TABLE savings_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT, goal_id INTEGER NOT NULL REFERENCES savings_goals(id) ON DELETE CASCADE,
      name TEXT, value REAL, sort_index INTEGER
    );
    INSERT INTO years VALUES (1, 2026), (2, 2025);
    INSERT INTO savings_goals VALUES
      (3, 1, 'Travel', 'enc:fixture-target', 0, '2026-01-01'),
      (6, 2, 'Travel', NULL, 1, '2025-01-01'),
      (40, 2, 'Previously removed', 0, 0, NULL);
    DELETE FROM savings_goals WHERE id = 40;
    INSERT INTO savings_items VALUES (12, 3, 'Synthetic deposit', 'enc:fixture-item', 2);
  `);
  return db;
}

test('migration preserves duplicate names, IDs, money and links across startups', () => {
  const db = oldDatabase();
  try {
    const items = db.prepare('SELECT * FROM savings_items').all();
    migrateGlobalSavings(db);
    const goals = db.prepare('SELECT * FROM savings_goals ORDER BY sort_index').all();
    assert.deepEqual(goals, [
      { id: 6, name: 'Travel', target_value: null, sort_index: 1, created_at: '2025-01-01' },
      { id: 3, name: 'Travel', target_value: 'enc:fixture-target', sort_index: 2, created_at: '2026-01-01' },
    ]);
    assert.deepEqual(db.prepare('SELECT * FROM savings_items').all(), items);
    assert.deepEqual(db.pragma('foreign_key_check'), []);
    migrateGlobalSavings(db);
    assert.deepEqual(db.prepare('SELECT * FROM savings_goals ORDER BY sort_index').all(), goals);
    db.exec('DELETE FROM years; INSERT INTO savings_goals(name) VALUES (\'New goal\')');
    assert.equal(db.prepare("SELECT id FROM savings_goals WHERE name = 'New goal'").get().id, 41);
    db.exec('DELETE FROM savings_goals WHERE id = 3');
    assert.deepEqual(db.prepare('SELECT * FROM savings_items').all(), []);
  } finally { db.close(); }
});

test('migration rolls back the rebuild if linked items fail the integrity check', () => {
  const db = oldDatabase();
  try {
    db.pragma('foreign_keys = OFF');
    db.exec('UPDATE savings_items SET goal_id = 100 WHERE id = 12');
    db.pragma('foreign_keys = ON');
    const before = db.prepare('SELECT * FROM savings_goals').all();
    assert.throws(() => migrateGlobalSavings(db), /failed integrity checks/);
    assert.deepEqual(db.prepare('SELECT * FROM savings_goals').all(), before);
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
    assert.equal(db.prepare('SELECT goal_id FROM savings_items').get().goal_id, 100);
  } finally { db.close(); }
});
