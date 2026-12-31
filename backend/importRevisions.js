import { createHash, createHmac, randomBytes } from 'node:crypto';
import { serialize } from 'node:v8';

export const workbookDigest = (data) => createHash('sha256').update(data).digest('hex');

export function createImportRevision(db) {
  const key = randomBytes(32);
  const prepare = (sql) => db.prepare(sql).raw().safeIntegers();
  const collections = {
    savings: [
      prepare('SELECT * FROM savings_goals ORDER BY id'),
      prepare('SELECT * FROM savings_items ORDER BY id'),
    ],
    subscriptions: [prepare('SELECT * FROM subscriptions ORDER BY id')],
  };
  const ledger = [
    prepare('SELECT * FROM years WHERE year = ?'),
    prepare('SELECT g.* FROM entry_groups g JOIN years y ON y.id = g.year_id WHERE y.year = ? ORDER BY g.id'),
    prepare('SELECT e.* FROM entries e JOIN years y ON y.id = e.year_id WHERE y.year = ? ORDER BY e.id'),
    prepare(`SELECT t.* FROM entry_tags t JOIN entries e ON e.id = t.entry_id
             JOIN years y ON y.id = e.year_id WHERE y.year = ? ORDER BY t.id`),
  ];

  return (digest, destination) => {
    const revision = createHmac('sha256', key).update(serialize([digest, destination]));
    const year = typeof destination === 'number';
    const statements = year ? ledger : collections[destination];
    // Hash stored values in order, preserving SQLite integer precision and keeping
    // the amount of live memory independent of the number of destination rows.
    for (const statement of statements) {
      revision.update(serialize(null));
      for (const row of statement.iterate(...(year ? [destination] : []))) {
        revision.update(serialize(row));
      }
    }
    return revision.digest('hex');
  };
}
