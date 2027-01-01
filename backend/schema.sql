-- Legacy single-owner schema used only to prepare pre-2.2 databases for migration.
CREATE TABLE IF NOT EXISTS years (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  year INTEGER UNIQUE NOT NULL
);

CREATE TABLE IF NOT EXISTS entry_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT CHECK(type IN ('income','expense')) NOT NULL,
  name TEXT NOT NULL,
  year_id INTEGER NOT NULL,
  sort_index INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(year_id) REFERENCES years(id)
);
CREATE INDEX IF NOT EXISTS idx_entry_groups_year_type ON entry_groups(year_id, type);

CREATE TABLE IF NOT EXISTS entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT CHECK(type IN ('income','expense')) NOT NULL,
  name TEXT NOT NULL,
  year_id INTEGER NOT NULL,
  group_id INTEGER,
  comment TEXT,
  Jan REAL DEFAULT 0, Feb REAL DEFAULT 0, Mar REAL DEFAULT 0, Apr REAL DEFAULT 0,
  May REAL DEFAULT 0, Jun REAL DEFAULT 0, Jul REAL DEFAULT 0, Aug REAL DEFAULT 0,
  Sep REAL DEFAULT 0, Oct REAL DEFAULT 0, Nov REAL DEFAULT 0, "Dec" REAL DEFAULT 0,
  sort_index INTEGER DEFAULT 0,
  FOREIGN KEY(year_id) REFERENCES years(id),
  FOREIGN KEY(group_id) REFERENCES entry_groups(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_entries_year_type ON entries(year_id, type);

CREATE TABLE IF NOT EXISTS savings_goals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  target_value REAL,
  sort_index INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS savings_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  goal_id INTEGER NOT NULL,
  name TEXT,
  value REAL DEFAULT 0,
  sort_index INTEGER DEFAULT 0,
  FOREIGN KEY(goal_id) REFERENCES savings_goals(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_savings_items_goal ON savings_items(goal_id);

CREATE TABLE IF NOT EXISTS entry_tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id INTEGER NOT NULL,
  month TEXT NOT NULL,
  color TEXT NOT NULL,
  text TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(entry_id) REFERENCES entries(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_entry_tags_entry_month ON entry_tags(entry_id, month);
CREATE INDEX IF NOT EXISTS idx_entry_tags_entry ON entry_tags(entry_id);

CREATE TABLE IF NOT EXISTS subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('paid', 'trial')),
  cycle_months INTEGER NOT NULL CHECK(cycle_months IN (1, 3, 12)),
  price_minor TEXT,
  currency TEXT NOT NULL DEFAULT 'PLN' CHECK(currency IN (
    'USD', 'EUR', 'GBP', 'JPY', 'CNY', 'CAD', 'AUD', 'CHF', 'PLN', 'INR',
    'HKD', 'SGD', 'SEK', 'NOK', 'DKK', 'NZD', 'MXN', 'BRL', 'ZAR', 'CZK'
  )),
  start_on TEXT NOT NULL,
  first_charge_on TEXT,
  trial_ends_on TEXT,
  cancel_by TEXT,
  manage_url TEXT,
  notes TEXT NOT NULL,
  cancelled_on TEXT
);
