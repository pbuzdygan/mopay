# Global Savings and XLSX import/export

## Intended outcome

Savings goals, their items and Subscriptions are available across working years. Changing, creating, deleting or replacing a year leaves both collections intact. Overview shows current savings balances alongside the selected year's ledger. An XLSX workbook can carry selected yearly ledgers and either global collection, including a workbook with only global data.

## Current behavior

- Savings goals require a year in SQLite. Year deletion, startup orphan cleanup and year overwrite during import can remove goals. The Savings API, Overview, sidebar and editing UI also depend on the working year. Subscriptions already have a global table and API.
- Export nests Savings inside each year and omits Subscriptions. The import parser accepts only year-named sheets and expects the template title in A1. The styled export uses another title and places Sum and Avg before Comment, so it cannot currently be used as an import file.
- Savings names and subscription names can repeat. The same goal name across old years may represent unrelated balances or a copy carried forward by the user. Automatic consolidation could change the user's balances.

## Proposed workbook contract

| Sheet | Contents |
| --- | --- |
| `YYYY` | Incomes and Expenses with groups, monthly values, tags and comments. The importer recognizes the revised export and template layouts from their markers and headers. Sum and Avg in the export are display columns. |
| `Savings` | One table with `Row type`, `Goal key`, `Goal name`, `Target (PLN)`, `Item name`, `Amount (PLN)`. Each `Goal` row declares a workbook-local key and name. Each `Item` row references a declared key and carries its signed amount and optional name. A blank target means no target. Preserve empty goals, unnamed items, zeros and order. |
| `Subscriptions` | One row per subscription, including archived rows, with headers and validation as described below. |

Generate a new template with sheet-specific instructions and empty global data tables. Each global sheet is optional and appears at most once. Keep support for legacy import templates, collecting their annual Savings blocks into a separate global preview with source years. If a workbook contains data in both the new Savings sheet and legacy Savings blocks, report the ambiguity and ask the user to keep one source. Provide conversion guidance for old styled exports. Keep ZIP/XML, workbook and worker budgets. Count the global sheets toward existing import limits and document splitting for exports above those limits.

### Subscriptions columns

| Column | Requirement |
| --- | --- |
| `Name` | Required, up to 80 characters. |
| `Type` | Required, `paid` or `trial`. |
| `Cycle (months)` | Required, `1`, `3` or `12`. |
| `Start date` | Required. |
| `Price (PLN)` | Required for `paid`, optional for `trial`. Accept 0 through 1,000,000 PLN with at most two decimal places. Convert exactly to integer grosz and distinguish blank from zero. |
| `First charge date` | Required for `paid`, optional for `trial`. |
| `Cancel by` | Required for `trial`, optional for `paid`. |
| `Trial end date` | Optional for `trial`, blank for `paid`. |
| `Management URL`, `Notes` | Optional. Apply existing HTTP(S), no-credentials and length rules. |
| `Cancelled on` | Optional. Preserve the archive date when restoring an exported row. |

Use `YYYY-MM-DD` for exported dates and accept genuine Excel date cells on import. PLN is implicit. Preserve the stored dates and recalculate next actions and events from them. Share the existing subscription validation rules where applicable. Define an explicit restore rule for persisted schedules so a deadline valid when originally saved can round-trip later, including overdue and archived records. Align archive-date validation with the existing archive action, which can archive a future-start subscription today. Keep the 500-subscription limit, including archived rows.

## Implementation sequence

1. **Migrate Savings and decouple the API.** Run an idempotent SQLite migration before demo seeding and code that uses the new schema. Preserve goal and item IDs, links, timestamps and monetary values, copying stored values without re-encoding them in the schema migration. Flatten ordering deterministically by source year, original order and ID. Verify row counts and foreign keys within the migration. Account for SQLite cascade behavior when rebuilding the parent table. Exclude Savings from year deletion, overwrite and year-orphan cleanup. Keep full database reset behavior. Update demo seeding to create its global sample goals once. Retain all existing goals as separate records.
2. **Update the app.** Use a global Savings query across the view, goal editor, Overview, sidebar and headers. Remove year requirements from Savings and allow access to both global views and XLSX actions on a database with no years. Restrict year setup to the yearly workflow. Update desktop, mobile and year management copy. Keep yearly reports explicit about which values represent the selected year and which show current savings balances.
3. **Ship the workbook changes together.** Export each selected global collection once, with its own checkbox alongside year selection. Default both global collections on and allow exporting them without years. Share format definitions and validation between template generation, export and parsing. For new exports, verify complete round-trip of ledgers, tags and both global collections within import budgets. Keep authenticated download and import routes, key-mismatch protection and encrypted persistence.
4. **Preview and apply imports.** Show year, goal, item and subscription counts and cell-level errors. Select global sheets independently of year selection. Import each selected collection into an empty destination or skip it by default if the destination has records. Offer Skip, Add and Replace independently for each global collection. Show the resulting record counts and one confirmation for all replacement choices. Missing or empty sheets leave existing data in place. Recheck destination state and capacity at write time. Apply all selected years and collections in one transaction. Refresh affected ledger, Savings, Subscriptions and Overview queries after success.
5. **Update documentation.** Describe the new workbook, minimum fields, legacy import, duplicate goals after migration and replacement scope in the import/export and Subscriptions guides. Document the SQLite backup and rollback procedure before release.

## Verification

- On disposable databases, verify fresh startup, second startup after migration, encrypted legacy data, repeated goal names across years, foreign keys, demo data, and rollback on a forced migration failure. Take a consistent SQLite backup before upgrading a live database. Restoring that backup to the previous version restores its point-in-time state, so retain any changes made after upgrading before rolling back.
- Verify that switching, overwriting and deleting a year leaves both global collections intact. Check validation without writes, mixed and global-only workbooks, legacy templates, mixed Add and Replace actions, replacement confirmation, retries, transaction rollback, subscription capacity, invalid dates/URLs/prices, and exported overdue or archived subscriptions. Cover missing targets, negative savings items, absent versus zero prices, and destination import limits.
- Run backend regressions with `node --test backend/tests/*.test.mjs` and syntax checks, an isolated startup and XLSX export/import into a fresh database, `npm --prefix frontend run build`, and desktop/mobile UI checks using `node --test frontend/tests/ui-transitions.mjs` plus the workbook workflows. Include first-run access without a budget year and refreshed views after import.

## References

[SQLite schema](../../backend/schema.sql), [DB initialization](../../backend/db.js), [year and import endpoints](../../backend/server.js), [subscription validation](../../backend/subscriptions.js), [workbook generation](../../backend/export.js), [template parser](../../backend/importTemplate.js), [import/export guide](../../docs/IMPORT_EXPORT.md).
