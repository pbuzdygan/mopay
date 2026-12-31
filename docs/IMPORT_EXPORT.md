# Import and export

[Back to README](../README.md) · [Backend tests and export failure behavior](TESTING.md#backend-regression-tests)

## Workbook contents

Open **Settings → Import & export** to download a template, export data or import an XLSX workbook. In the export dialog, select each year or worksheet you want to include. **Savings** and **Subscriptions** are optional. You can export or import them before creating a budget year. Current Mopay exports can be imported directly within the import limits.

| Worksheet | Data |
| --- | --- |
| Four-digit year, such as `2026` | Incomes and Expenses, entry groups, monthly amounts, tags and comments. |
| `Savings` | Global goals and their items. |
| `Subscriptions` | Paid and trial subscriptions, including archived records. |

Both global sheets are optional and each can appear once. Remove unused sheets, including the `YYYY` example if you only import global data. For new input use the downloaded template and keep the sheet titles and headers. Any `.xlsx` filename is accepted.

### Yearly ledger

- Rename the template's `YYYY` sheet to a four-digit year. Keep `Mopay Import Template` in A1.
- Keep the `Incomes` and `Expenses` section labels in column A. Section end markers and the header row are optional. Missing sections produce a preview warning.
- Entry rows use Name, Jan to Dec and Comment. Names have an 80-character limit and comments a 240-character limit. `Group: <name>` begins a group with a name of up to 40 characters. Use `Group:` to return to ungrouped entries. In import templates, `Group: Ungrouped` also returns to ungrouped entries.
- Use numbers for monthly amounts. An empty monthly cell or `-` leaves that month blank in Mopay. Enter `0` to record an explicit zero. Decimal comma and spaces as thousands separators are accepted. Invalid amounts and formulas without a cached result are reported with the cell address.
- The example rows in the template start with blank monthly amounts. Remove any unused examples before importing. If kept, they appear in the preview and are imported as real data.
- A current Mopay export identifies itself in A1. Add entries below the Incomes or Expenses column headers using Name, the month columns and Comment. For earlier exports, the importer reads those same fields and ignores the saved monthly totals, Sum and Avg. In earlier files with a hidden column Q, leave Q blank on added rows.

### Savings

Keep the title and header rows of the `Savings` sheet. Add a `Goal` row with a unique `Goal key` of up to 80 characters and a `Goal name` of up to 80 characters. An empty `Target` represents a goal without a target. Add an `Item` row for each contribution or withdrawal using the same key, a required signed `Amount` and an optional `Item name` of up to 80 characters.

| Row type | Goal key | Goal name | Target | Item name | Amount |
| --- | --- | --- | --- | --- | --- |
| Goal | travel | Holiday | 3000 | | |
| Item | travel | | | Deposit | 250 |
| Item | travel | | | Booking | -80 |

The key only links rows within one worksheet. Different goals can have the same name. Older Savings sheets with `Target (PLN)` and `Amount (PLN)` still import.

### Subscriptions

Use one row per subscription. Keep the following columns in the template's order. Use `YYYY-MM-DD` or an Excel date cell for dates.

| Column | Requirement |
| --- | --- |
| `Name` | Required. Up to 80 characters. |
| `Type` | Required. `paid` or `trial`. |
| `Cycle (months)` | Required. `1`, `3` or `12`. |
| `Start date` | Required. |
| `Price` | Required for paid subscriptions. Optional for trials. Use 0 to 1,000,000 with up to two decimal places. JPY uses whole numbers. |
| `First charge date` | Required for paid subscriptions. Optional for trials. |
| `Cancel by` | Required for trials. Optional for paid subscriptions. |
| `Trial end date` | Optional for trials. Leave blank for paid subscriptions. |
| `Management URL` | Optional. HTTP or HTTPS without credentials, up to 1,000 characters. |
| `Notes` | Optional. Up to 500 characters. |
| `Cancelled on` | Optional. A date restores the subscription as archived. |
| `Currency` | Optional. Use a [supported currency code](SUBSCRIPTIONS.md). Blank means PLN. |

Older subscription sheets with `Price (PLN)` are imported in PLN.

Charge dates, cancellation deadlines and trial end dates must be on or after the start date. For a trial, the cancellation deadline must be on or before its end and possible first charge. The first charge must be on or after the trial end when both dates are supplied. Imported paid schedules retain their saved deadlines. A subscription can be archived before its future start date. The limit is 500 subscriptions including archived records.

### Preview and import actions

After validation, choose an action for each worksheet. The preview shows what the file contains and what the selected action will do. **Add** is preselected for new years and empty collections. **Skip** is preselected for existing years and populated collections.

- **Skip** leaves the existing records in place and skips that worksheet.
- **Add** creates a new year or appends the Savings or Subscriptions records from the worksheet. Existing records keep their names and balances. Goals and subscriptions with matching names are imported as separate records, so adding the same workbook twice creates another copy. Adding subscriptions must stay within the 500-record limit, including archived records.
- **Replace** overwrites the selected year's entries, groups and tags, or replaces all records in the selected global collection. The confirmation lists the years and collections being replaced.

Each action is independent. For example, add Savings while replacing Subscriptions in the same import. Empty or missing global sheets leave the corresponding collections alone. All selected data is imported in one database transaction.

If data selected for replacement changes after preview, Mopay refreshes the preview. Review the current data, select the actions again and confirm replacement. The import applies no changes until the revised selection is submitted.

API clients must send the applicable `replacementRevisions` from `/api/import/validate` with a replacement request to `/api/import`. The keys are year numbers as strings, `savings` and `subscriptions`. A missing or stale revision returns HTTP 409 `IMPORT_PREVIEW_STALE`. Validate the same workbook again and confirm the replacement before retrying.

### Older files and upgrades

Mopay imports its earlier templates with Savings blocks inside yearly sheets. The preview groups those goals into a single Savings collection and identifies the source years. If the file contains both legacy Savings blocks and a populated `Savings` sheet, keep one source. For an older styled export titled `Mopay Export YYYY`, copy the data into the current template.

Before upgrading a database with yearly Savings, make a consistent SQLite backup. The upgrade keeps each old goal and its items, including same-name goals from different years. Review any goals you previously copied forward to avoid including both copies in your current balances. Rolling back to an older version requires restoring the pre-upgrade backup. Keep a separate copy of the upgraded data if you need records added after the backup.

## XLSX import limits

Validation and import share one parser slot. The authenticated JSON body limit remains 10 MB; XLSX data must use canonical base64 and stay within these fixed budgets:

| Resource | Limit |
| --- | --- |
| Compressed XLSX | 6 MiB |
| Actual expanded archive content | 24 MiB total, 4 MiB per member |
| Archive members / worksheets | 128 / 20 |
| Rows / columns | 5000 / 64 per worksheet, counting the highest row/column holding a cell value and merged ranges; 10000 rows total |
| Explicit cells / merged cell area | 100000 each, across the workbook |
| XML nesting depth | 32 |
| Parsing deadline / worker old-space | 30 seconds / 192 MiB |

Members are streamed and counted before ExcelJS parsing, then rebuilt with checked names/content to avoid differing ZIP filename interpretations. No archive is extracted. DTDs, encrypted/unsupported archives, duplicate/traversal paths and excessively long/deep member names are rejected. Worksheet rows without cell values and the optional `<dimension>` element are removed before any check (LibreOffice writes such rows up to row 1048576 after rows are deleted); all budgets then apply to exactly the rebuilt content ExcelJS receives, so sparse rows holding values and merged ranges still count toward the limits. An additional sheet-ID bound prevents pathological sparse allocation; returned model IDs are normalized internally. Parsing runs in a worker without inherited environment credentials; its heap bound complements byte budgets and is not an operating-system memory limit.

Excessive files return `413 IMPORT_LIMIT_EXCEEDED`; concurrent parsing returns `429 IMPORT_BUSY` with `Retry-After: 1`; the deadline returns `408 IMPORT_TIMEOUT`. Existing `423 IMPORT_IN_PROGRESS` protects a running import. Both endpoints apply the same limits before database writes. Split oversized workbooks by year or remove unused content before retrying. The two global worksheets count toward the worksheet limit. Use a SQLite backup for a full restore if one global collection exceeds the import limits.

## XLSX export limits

Mopay estimates the size of the selected years and collections before building a workbook. Selections above 40,000 estimated cells, including an allowance for tag notes and headers, return `413 EXPORT_LIMIT_EXCEEDED`. Export fewer years or collections in each file. Use a consistent SQLite backup for a full copy or if an individual year or collection exceeds the export limit.

