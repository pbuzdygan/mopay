import { createHash, createHmac, randomBytes } from 'node:crypto';
import { serialize } from 'node:v8';

export const workbookDigest = (data) => createHash('sha256').update(data).digest('hex');

const key = randomBytes(32);

export function createImportRevision(db, ownerId) {
  const prepare = (sql) => db.prepare(sql).raw().safeIntegers();
  const collections = {
    savings: [
      prepare('SELECT * FROM savings_goals WHERE owner_id = @ownerId ORDER BY id'),
      prepare('SELECT * FROM savings_items WHERE owner_id = @ownerId ORDER BY id'),
    ],
    subscriptions: [prepare('SELECT * FROM subscriptions WHERE owner_id = @ownerId ORDER BY id')],
  };
  const ledger = [
    prepare('SELECT * FROM years WHERE owner_id = @ownerId AND year = ?'),
    prepare('SELECT g.* FROM entry_groups g JOIN years y ON y.id = g.year_id AND y.owner_id = g.owner_id WHERE y.owner_id = @ownerId AND y.year = ? ORDER BY g.id'),
    prepare('SELECT e.* FROM entries e JOIN years y ON y.id = e.year_id AND y.owner_id = e.owner_id WHERE y.owner_id = @ownerId AND y.year = ? ORDER BY e.id'),
    prepare(`SELECT t.* FROM entry_tags t JOIN entries e ON e.id = t.entry_id AND e.owner_id = t.owner_id
             JOIN years y ON y.id = e.year_id AND y.owner_id = e.owner_id WHERE y.owner_id = @ownerId AND y.year = ? ORDER BY t.id`),
  ];

  return (digest, destination) => {
    const revision = createHmac('sha256', key).update(serialize([ownerId, digest, destination]));
    const year = typeof destination === 'number';
    const statements = year ? ledger : collections[destination];
    // Hash stored values in order, preserving SQLite integer precision and keeping
    // the amount of live memory independent of the number of destination rows.
    for (const statement of statements) {
      revision.update(serialize(null));
      for (const row of statement.iterate({ ownerId }, ...(year ? [destination] : []))) {
        revision.update(serialize(row));
      }
    }
    return revision.digest('hex');
  };
}
