import fs from 'node:fs';
import { KEY_FINGERPRINT } from './encryption.js';
import { runEncryptionMigration, evaluateEncryptionState, repairEncryptionState } from './migration.js';
import { runGroupsMigration } from './groupsMigration.js';
import { runTagsMigration } from './tagsMigration.js';
import { migrateGlobalSavings } from './savingsMigration.js';
import { migrateSubscriptionCurrencies } from './subscriptionMigration.js';

const legacySchema = fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
const ledgerSchema = fs.readFileSync(new URL('./ledgerSchema.sql', import.meta.url), 'utf8');
export const legacyOwner = 'legacy';
const tables = ['years', 'entry_groups', 'entries', 'savings_goals', 'savings_items', 'entry_tags', 'subscriptions'];
const hasTable = (db, table) =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ? AND type = 'table'").get(table));

export function readLedgerFingerprint(db) {
  return hasTable(db, 'meta') ? db.prepare("SELECT value FROM meta WHERE key = 'enc_key_fingerprint'").get()?.value : undefined;
}

export function prepareLedger(db, { demo = false } = {}) {
  const priorKey = readLedgerFingerprint(db);
  if (priorKey && priorKey !== KEY_FINGERPRINT) return false;
  const alreadyScoped = hasTable(db, 'ledger_owners');
  if (alreadyScoped) return true;
  const existingLedger = hasTable(db, 'years');
  if (existingLedger) {
    db.exec(legacySchema);
    migrateGlobalSavings(db);
    migrateSubscriptionCurrencies(db, legacySchema);
    runTagsMigration(db);
    runGroupsMigration(db);
    cleanupLegacyOrphans(db);
  }
  db.transaction(() => {
    for (const table of existingLedger ? tables : []) {
      db.exec(`ALTER TABLE "${table}" RENAME TO "previous_${table}"`);
    }
    const schema = demo ? ledgerSchema.replaceAll('owner_id TEXT NOT NULL', "owner_id TEXT NOT NULL DEFAULT 'legacy'") : ledgerSchema;
    db.exec(schema);
    if (existingLedger || demo) db.prepare('INSERT INTO ledger_owners(id) VALUES (?)').run(legacyOwner);
    for (const table of existingLedger ? tables : []) {
      const currentColumns = db.prepare(`PRAGMA table_info("${table}")`).all().map(row => row.name);
      const oldColumns = db.prepare(`PRAGMA table_info("previous_${table}")`).all().map(row => row.name);
      const columns = currentColumns.filter(column => oldColumns.includes(column))
        .map(column => `"${column.replaceAll('"', '""')}"`).join(', ');
      db.prepare(`INSERT INTO "${table}" (owner_id, ${columns}) SELECT ?, ${columns} FROM "previous_${table}"`).run(legacyOwner);
      const previous = db.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get(`previous_${table}`);
      if (previous) {
        const updated = db.prepare('UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = ?').run(previous.seq, table);
        if (!updated.changes) db.prepare('INSERT INTO sqlite_sequence(name, seq) VALUES (?, ?)').run(table, previous.seq);
      }
    }
    for (const table of existingLedger ? [...tables].reverse() : []) db.exec(`DROP TABLE "previous_${table}"`);
    runEncryptionMigration(db);
    if (evaluateEncryptionState(db).sources.length) repairEncryptionState(db);
    db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES (?, ?)').run('enc_key_fingerprint', KEY_FINGERPRINT);
    db.prepare("DELETE FROM meta WHERE key IN ('pin_hash', 'enc_key_mismatch')").run();
  }).immediate();
  return true;
}
function cleanupLegacyOrphans(db) {
  const orphanTagCount = Number(
    db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM entry_tags t
         LEFT JOIN entries e ON e.id = t.entry_id
         WHERE e.id IS NULL`
      )
      .get()?.cnt ?? 0
  );
  if (orphanTagCount > 0) {
    db.prepare(
      `DELETE FROM entry_tags
       WHERE entry_id NOT IN (SELECT id FROM entries)`
    ).run();
  }

  const orphanEntryCount = Number(
    db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM entries e
         LEFT JOIN years y ON y.id = e.year_id
         WHERE y.id IS NULL`
      )
      .get()?.cnt ?? 0
  );
  if (orphanEntryCount > 0) {
    db.prepare(
      `DELETE FROM entries
       WHERE year_id NOT IN (SELECT id FROM years)`
    ).run();
  }

  const orphanGroupCount = Number(
    db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM entry_groups g
         LEFT JOIN years y ON y.id = g.year_id
         WHERE y.id IS NULL`
      )
      .get()?.cnt ?? 0
  );
  if (orphanGroupCount > 0) {
    db.prepare(
      `DELETE FROM entry_groups
       WHERE year_id NOT IN (SELECT id FROM years)`
    ).run();
  }

  const orphanItemCount = Number(
    db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM savings_items i
         LEFT JOIN savings_goals g ON g.id = i.goal_id
         WHERE g.id IS NULL`
      )
      .get()?.cnt ?? 0
  );
  if (orphanItemCount > 0) {
    db.prepare(
      `DELETE FROM savings_items
       WHERE goal_id NOT IN (SELECT id FROM savings_goals)`
    ).run();
  }

  console.log(
    'Maintenance: orphan cleanup finished (removed: ' +
      `tags=${orphanTagCount}, ` +
      `entries=${orphanEntryCount}, ` +
      `groups=${orphanGroupCount}, ` +
      `` +
      `items=${orphanItemCount})`
  );
}