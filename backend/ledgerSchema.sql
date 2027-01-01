CREATE TABLE IF NOT EXISTS ledger_owners (id TEXT PRIMARY KEY NOT NULL);

CREATE TABLE IF NOT EXISTS years (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL REFERENCES ledger_owners(id) ON DELETE CASCADE,
  year INTEGER NOT NULL,
  UNIQUE(owner_id, year),
  UNIQUE(id, owner_id)
);

CREATE TABLE IF NOT EXISTS entry_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL REFERENCES ledger_owners(id) ON DELETE CASCADE,
  type TEXT CHECK(type IN ('income','expense')) NOT NULL,
  name TEXT NOT NULL,
  year_id INTEGER NOT NULL,
  sort_index INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(year_id, owner_id) REFERENCES years(id, owner_id) ON DELETE CASCADE,
  UNIQUE(id, owner_id)
);
CREATE INDEX IF NOT EXISTS ledger_entry_groups_year_type ON entry_groups(owner_id, year_id, type);

CREATE TABLE IF NOT EXISTS entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL REFERENCES ledger_owners(id) ON DELETE CASCADE,
  type TEXT CHECK(type IN ('income','expense')) NOT NULL,
  name TEXT NOT NULL,
  year_id INTEGER NOT NULL,
  group_id INTEGER,
  comment TEXT,
  Jan REAL DEFAULT 0, Feb REAL DEFAULT 0, Mar REAL DEFAULT 0, Apr REAL DEFAULT 0,
  May REAL DEFAULT 0, Jun REAL DEFAULT 0, Jul REAL DEFAULT 0, Aug REAL DEFAULT 0,
  Sep REAL DEFAULT 0, Oct REAL DEFAULT 0, Nov REAL DEFAULT 0, "Dec" REAL DEFAULT 0,
  sort_index INTEGER DEFAULT 0,
  FOREIGN KEY(year_id, owner_id) REFERENCES years(id, owner_id) ON DELETE CASCADE,
  FOREIGN KEY(group_id, owner_id) REFERENCES entry_groups(id, owner_id),
  UNIQUE(id, owner_id)
);
CREATE INDEX IF NOT EXISTS ledger_entries_year_type ON entries(owner_id, year_id, type);

CREATE TABLE IF NOT EXISTS savings_goals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL REFERENCES ledger_owners(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  target_value REAL,
  sort_index INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(id, owner_id)
);

CREATE TABLE IF NOT EXISTS savings_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL REFERENCES ledger_owners(id) ON DELETE CASCADE,
  goal_id INTEGER NOT NULL,
  name TEXT,
  value REAL DEFAULT 0,
  sort_index INTEGER DEFAULT 0,
  FOREIGN KEY(goal_id, owner_id) REFERENCES savings_goals(id, owner_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ledger_savings_items_goal ON savings_items(owner_id, goal_id);

CREATE TABLE IF NOT EXISTS entry_tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL REFERENCES ledger_owners(id) ON DELETE CASCADE,
  entry_id INTEGER NOT NULL,
  month TEXT NOT NULL,
  color TEXT NOT NULL,
  text TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(entry_id, owner_id) REFERENCES entries(id, owner_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS ledger_entry_tags_entry_month ON entry_tags(entry_id, month);
CREATE INDEX IF NOT EXISTS ledger_entry_tags_entry ON entry_tags(owner_id, entry_id);

CREATE TABLE IF NOT EXISTS subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL REFERENCES ledger_owners(id) ON DELETE CASCADE,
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

CREATE INDEX IF NOT EXISTS ledger_savings_goals_owner ON savings_goals(owner_id, sort_index, id);
CREATE INDEX IF NOT EXISTS ledger_subscriptions_owner ON subscriptions(owner_id, id);
CREATE INDEX IF NOT EXISTS ledger_entries_group ON entries(owner_id, group_id);
