export function migrateGlobalSavings(db) {
  // Dropping the old parent with foreign keys enabled would cascade into savings_items.
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      if (!db.pragma('table_info(savings_goals)').some(column => column.name === 'year_id')) return;

      const count = db.prepare('SELECT COUNT(*) AS count FROM savings_goals').get().count;
      const sequence = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'savings_goals'").get()?.seq ?? 0;
      db.exec(`
        CREATE TABLE global_savings_goals (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          target_value REAL,
          sort_index INTEGER DEFAULT 0,
          created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO global_savings_goals(id, name, target_value, sort_index, created_at)
        SELECT g.id, g.name, g.target_value,
               ROW_NUMBER() OVER (ORDER BY y.year, g.sort_index, g.id), g.created_at
        FROM savings_goals g LEFT JOIN years y ON y.id = g.year_id;
        DROP TABLE savings_goals;
        ALTER TABLE global_savings_goals RENAME TO savings_goals;
      `);
      if (sequence > 0) {
        db.prepare("INSERT INTO sqlite_sequence(name, seq) SELECT 'savings_goals', 0 WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'savings_goals')").run();
        db.prepare("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'savings_goals'").run(sequence);
      }
      if (db.prepare('SELECT COUNT(*) AS count FROM savings_goals').get().count !== count ||
          db.pragma('foreign_key_check(savings_items)').length) {
        throw new Error('Global Savings migration failed integrity checks');
      }
    }).immediate();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}
