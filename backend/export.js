import ExcelJS from 'exceljs';
import { decryptToNumber } from './encryption.js';

import { serializeSubscription } from './subscriptions.js';
import { subscriptionPriceScale } from './subscriptionInput.js';
import { GLOBAL_SHEETS, globalSheetTitle, ledgerExportTitle, NOTE_ONLY_TAG_FILL } from './workbookFormat.js';

const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const CURRENCY_FORMAT = '#,##0.00';
const MAX_EXPORT_CELLS = 40_000;

const palette = {
  accent: '6667AB',
  accentHover: '5B5DA0',
  surface: 'FFFFFF',
  surfaceAlt: 'F7F8FB',
  subtle: 'ECEFFC',
  border: 'D8DAF0',
  text: '1C1C28',
  textMuted: '5A5B6A',
  textOnAccent: 'FFFFFF',
};

const toArgb = (hex) => {
  const clean = hex.replace('#', '').trim();
  return `FF${clean.toUpperCase()}`;
};

const buildBorder = () => ({
  top: { style: 'thin', color: { argb: toArgb(palette.border) } },
  bottom: { style: 'thin', color: { argb: toArgb(palette.border) } },
  left: { style: 'thin', color: { argb: toArgb(palette.border) } },
  right: { style: 'thin', color: { argb: toArgb(palette.border) } },
});

const fills = {
  accent: { type: 'pattern', pattern: 'solid', fgColor: { argb: toArgb(palette.accent) } },
  header: { type: 'pattern', pattern: 'solid', fgColor: { argb: toArgb(palette.subtle) } },
  body: { type: 'pattern', pattern: 'solid', fgColor: { argb: toArgb(palette.surface) } },
};

const TAG_COLOR_MAP = {
  grey: 'D9D9D9',
  green: '92D050',
  orange: 'FFC000',
  red: 'FF0000',
};

function applyAccentFillAndWhiteText(row) {
  row.eachCell((cell) => {
    cell.fill = fills.accent;
    cell.font = {
      ...(cell.font ?? {}),
      bold: true,
      color: { argb: toArgb(palette.textOnAccent) },
    };
  });
}

function styleTableRow(row, variant = 'body', textColumns = [1], includeEmpty = false) {
  const fill = variant === 'body' ? fills.body : fills.header;

  row.eachCell({ includeEmpty }, (cell, colNumber) => {
    cell.fill = fill;
    cell.border = buildBorder();
    const isTextColumn = textColumns.includes(colNumber);
    cell.alignment = {
      vertical: 'middle',
      horizontal: variant === 'header' ? 'center' : isTextColumn ? 'left' : 'right',
    };
    cell.font = {
      bold: variant !== 'body',
      color: { argb: toArgb(palette.text) },
    };
    if (!isTextColumn && typeof cell.value === 'number') {
      cell.numFmt = CURRENCY_FORMAT;
    }
  });
}

function styleSectionTitle(sheet, rowIndex, text) {
  sheet.mergeCells(rowIndex, 1, rowIndex, 4);
  const cell = sheet.getCell(rowIndex, 1);
  cell.value = text;
  cell.font = {
    bold: true,
    size: 14,
    color: { argb: toArgb(palette.accentHover) },
  };
  cell.alignment = { vertical: 'middle' };
}

function renderEntriesSection(db, ownerId, sheet, year, type, startRow) {
  const sectionRow = sheet.getRow(startRow);
  sectionRow.getCell(1).value = type === 'income' ? 'Incomes' : 'Expenses';
  styleTableRow(sectionRow, 'group');
  const headerRow = sheet.addRow(['Name', ...MONTHS, 'Comment']);
  const commentColumnIndex = 1 + MONTHS.length + 1;
  styleTableRow(headerRow, 'header', [1, commentColumnIndex]);
  applyAccentFillAndWhiteText(headerRow);

  const groups = db
    .prepare(
      `SELECT g.id, g.name, g.sort_index AS sortIndex
       FROM entry_groups g
       JOIN years y ON y.id = g.year_id AND y.owner_id = g.owner_id
       WHERE y.owner_id = @ownerId AND y.year=? AND g.type=?
       ORDER BY g.sort_index, g.id`
    )
    .all({ ownerId }, year, type);

  const rows = db
    .prepare(
      `SELECT e.id, e.name, e.comment, e.group_id AS groupId, e.sort_index,
              e.Jan, e.Feb, e.Mar, e.Apr, e.May, e.Jun, e.Jul, e.Aug, e.Sep, e.Oct, e.Nov, e."Dec" as Decm,
              g.sort_index AS groupSortIndex, g.id AS groupJoinId
       FROM entries e
       JOIN years y ON e.year_id=y.id AND y.owner_id = e.owner_id
       LEFT JOIN entry_groups g ON g.id = e.group_id AND g.owner_id = e.owner_id
       WHERE y.owner_id = @ownerId AND y.year=? AND e.type=?
       ORDER BY (e.group_id IS NULL) ASC, g.sort_index ASC, g.id ASC, e.sort_index ASC, e.id ASC`
    )
    .all({ ownerId }, year, type);

  const tagRows = db
    .prepare(
      `SELECT t.entry_id as entryId, t.month, t.color, t.text
       FROM entry_tags t
       JOIN entries e ON e.id = t.entry_id AND e.owner_id = t.owner_id
       JOIN years y ON y.id = e.year_id AND y.owner_id = e.owner_id
       WHERE y.owner_id = @ownerId AND y.year=? AND e.type=?`
    )
    .all({ ownerId }, year, type);

  const tagsByEntry = new Map();
  for (const tag of tagRows) {
    if (!tagsByEntry.has(tag.entryId)) tagsByEntry.set(tag.entryId, {});
    tagsByEntry.get(tag.entryId)[tag.month] = { color: tag.color, text: tag.text?.trim() };
  }

  const rowsByGroup = new Map();
  for (const entry of rows) {
    const key = entry.groupId ?? null;
    if (!rowsByGroup.has(key)) rowsByGroup.set(key, []);
    rowsByGroup.get(key).push(entry);
  }

  const renderGroupRow = (label = '') => {
    const groupRow = sheet.addRow([label ? `Group: ${label}` : 'Group:']);
    styleTableRow(groupRow, 'group', [1, commentColumnIndex]);
  };

  const renderEntry = (entry) => {
    const values = MONTHS.map((month) => {
      const raw = month === 'Dec' ? entry.Decm : entry[month];
      return raw == null ? '-' : decryptToNumber(raw);
    });
    const dataRow = sheet.addRow([entry.name, ...values, entry.comment ?? '']);
    styleTableRow(dataRow, 'body', [1, commentColumnIndex]);

    const entryTags = tagsByEntry.get(entry.id);
    if (entryTags) {
      MONTHS.forEach((month, monthIdx) => {
        const tag = entryTags[month];
        if (!tag) return;
        const colorHex = tag.color === 'none' ? NOTE_ONLY_TAG_FILL : TAG_COLOR_MAP[tag.color];
        const cellIndex = 2 + monthIdx;
        const cell = dataRow.getCell(cellIndex);
        if (tag.text) {
          cell.note = tag.text;
        }
        if (!colorHex) return;
        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: toArgb(colorHex) },
        };
      });
    }
  };

  // If grouping isn't used (no groups exist), keep the export identical to pre-grouping versions.
  if (!groups.length) {
    for (const entry of rows) renderEntry(entry);
  } else {
    // Render created groups (even if empty), then ungrouped last (only if there are entries)
    for (const g of groups) {
      renderGroupRow(g.name);
      const groupEntries = rowsByGroup.get(g.id) ?? [];
      for (const entry of groupEntries) renderEntry(entry);
    }
    const ungroupedEntries = rowsByGroup.get(null) ?? [];
    if (ungroupedEntries.length) {
      renderGroupRow();
      for (const entry of ungroupedEntries) renderEntry(entry);
    }
  }

  const spacer = sheet.addRow([]);
  return spacer.number + 1;
}

function renderTemplateEntriesSection(sheet, type, startRow) {
  styleSectionTitle(sheet, startRow, type === 'income' ? 'Incomes' : 'Expenses');
  const headerRow = sheet.addRow(['Name', ...MONTHS, 'Comment']);
  const commentColumnIndex = 1 + MONTHS.length + 1;
  styleTableRow(headerRow, 'header', [1, commentColumnIndex]);
  applyAccentFillAndWhiteText(headerRow);

  const emptyAmounts = MONTHS.map(() => null);
  const exampleName = type === 'income' ? 'Example Income' : 'Example Expense';
  const exampleUngroupedName = type === 'income' ? 'Example Ungrouped Income' : 'Example Ungrouped Expense';

  const blanks = MONTHS.map(() => '');
  const groupRow = sheet.addRow(['Group: Example name', ...blanks, '']);
  styleTableRow(groupRow, 'group', [1, commentColumnIndex]);
  const dataRow = sheet.addRow([exampleName, ...emptyAmounts, '']);
  styleTableRow(dataRow, 'body', [1, commentColumnIndex], true);

  const ungroupedRow = sheet.addRow(['Group: Ungrouped', ...blanks, '']);
  styleTableRow(ungroupedRow, 'group', [1, commentColumnIndex]);
  const dataRow2 = sheet.addRow([exampleUngroupedName, ...emptyAmounts, '']);
  styleTableRow(dataRow2, 'body', [1, commentColumnIndex], true);

  const sectionLabel = type === 'income' ? 'Incomes' : 'Expenses';
  const endRow = sheet.addRow([`End of ${sectionLabel}`, ...blanks, '']);
  styleTableRow(endRow, 'header', [1, commentColumnIndex]);
  applyAccentFillAndWhiteText(endRow);

  const spacer = sheet.addRow([]);
  return spacer.number + 1;
}

function addGlobalSheet(workbook, definition, rows) {
  const { name, headers, instructions } = definition;
  const sheet = workbook.addWorksheet(name);
  sheet.columns = headers.map(header => ({ width: Math.max(19, header.length + 4) }));
  styleSectionTitle(sheet, 1, globalSheetTitle(name));
  sheet.mergeCells(2, 1, 2, headers.length);
  sheet.getCell(2, 1).value = instructions;
  const header = sheet.addRow(headers);
  styleTableRow(header, 'header');
  applyAccentFillAndWhiteText(header);
  const savings = name === GLOBAL_SHEETS.savings.name;
  const textColumns = savings ? [1, 2, 3, 5] : [1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12];
  for (const values of rows) {
    const row = sheet.addRow(values);
    styleTableRow(row, 'body', textColumns);
    if (!savings && values[11] === 'JPY') row.getCell(5).numFmt = '#,##0';
  }
}

function savingsRows(db, ownerId) {
  const goals = db.prepare('SELECT * FROM savings_goals WHERE owner_id = @ownerId ORDER BY sort_index, id').all({ ownerId });
  const items = db.prepare('SELECT * FROM savings_items WHERE owner_id = @ownerId ORDER BY sort_index, id').all({ ownerId });
  const itemsByGoal = new Map();
  for (const item of items) {
    if (!itemsByGoal.has(item.goal_id)) itemsByGoal.set(item.goal_id, []);
    itemsByGoal.get(item.goal_id).push(item);
  }
  return goals.flatMap((goal, index) => {
    const key = String(index + 1);
    const target = goal.target_value == null ? null : decryptToNumber(goal.target_value);
    return [
      ['Goal', key, goal.name, target],
      ...(itemsByGoal.get(goal.id) ?? []).map(item =>
        ['Item', key, null, null, item.name, decryptToNumber(item.value)]
      ),
    ];
  });
}

function subscriptionRows(db, ownerId) {
  return db.prepare('SELECT * FROM subscriptions WHERE owner_id = @ownerId ORDER BY id').all({ ownerId }).map(row => {
    const item = serializeSubscription(row);
    return [item.name, item.kind, item.cycleMonths, item.startOn,
      item.priceMinor === null ? null : item.priceMinor / subscriptionPriceScale(item.currency), item.firstChargeOn,
      item.cancelBy, item.trialEndsOn, item.manageUrl, item.notes, item.cancelledOn, item.currency];
  });
}

function checkExportBudget(db, ownerId, years, savings, subscriptions) {
  const ledgerCounts = db.prepare(`SELECT
    (SELECT COUNT(*) FROM entries WHERE owner_id = @ownerId AND year_id=@id) AS entries,
    (SELECT COUNT(*) FROM entry_groups WHERE owner_id = @ownerId AND year_id=@id) AS groups,
    (SELECT COUNT(*) FROM entry_tags t JOIN entries e ON e.id=t.entry_id AND e.owner_id=t.owner_id WHERE t.owner_id = @ownerId AND e.year_id=@id) AS tags`);
  let cells = 0;
  for (const { id } of years) {
    const { entries, groups, tags } = ledgerCounts.get({ ownerId, id });
    // Include title and header cells, and reserve extra space for Excel notes.
    cells += 40 + entries * (MONTHS.length + 2) + groups + tags * 4;
  }
  if (savings) {
    const { count } = db.prepare('SELECT (SELECT COUNT(*) FROM savings_goals WHERE owner_id = @ownerId) + (SELECT COUNT(*) FROM savings_items WHERE owner_id = @ownerId) AS count').get({ ownerId });
    cells += (count + 3) * GLOBAL_SHEETS.savings.headers.length;
  }
  if (subscriptions) {
    const { count } = db.prepare('SELECT COUNT(*) AS count FROM subscriptions WHERE owner_id = @ownerId').get({ ownerId });
    cells += (count + 3) * GLOBAL_SHEETS.subscriptions.headers.length;
  }
  if (cells > MAX_EXPORT_CELLS) {
    throw Object.assign(new Error('Workbook exceeds export limits'), { code: 'EXPORT_LIMIT_EXCEEDED' });
  }
}

export const exportYearsToWorkbook = (db, ownerId, years, options) => db.transaction(({ savings = true, subscriptions = true } = {}) => {
  const yearLookup = db.prepare('SELECT year, id FROM years WHERE owner_id = @ownerId AND year=?');
  const selectedYears = years.map(year => yearLookup.get({ ownerId }, year)).filter(Boolean);
  checkExportBudget(db, ownerId, selectedYears, savings, subscriptions);
  const workbook = new ExcelJS.Workbook();

  for (const { year } of selectedYears) {
    const sheet = workbook.addWorksheet(String(year));
    sheet.mergeCells(1, 1, 1, 8);
    const headCell = sheet.getCell(1, 1);
    headCell.value = ledgerExportTitle(year);
    headCell.font = {
      bold: true,
      size: 16,
      color: { argb: toArgb(palette.textOnAccent) },
    };
    headCell.alignment = { horizontal: 'center', vertical: 'middle' };
    headCell.fill = fills.accent;
    headCell.border = buildBorder();

    const expenseStart = renderEntriesSection(db, ownerId, sheet, year, 'income', 3);
    renderEntriesSection(db, ownerId, sheet, year, 'expense', expenseStart);

    sheet.columns = [
      { key: 'name', width: 24 },
      ...Array.from({ length: 12 }, () => ({ width: 10 })),
      { key: 'comment', width: 28 },
    ];
  }

  if (savings) addGlobalSheet(workbook, GLOBAL_SHEETS.savings, savingsRows(db, ownerId));
  if (subscriptions) addGlobalSheet(workbook, GLOBAL_SHEETS.subscriptions, subscriptionRows(db, ownerId));

  return workbook;
})(options);

export async function exportImportTemplateWorkbook() {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('YYYY');
  sheet.mergeCells(1, 1, 1, 8);
  const headCell = sheet.getCell(1, 1);
  headCell.value = 'Mopay Import Template';
  headCell.font = {
    bold: true,
    size: 16,
    color: { argb: toArgb(palette.textOnAccent) },
  };
  headCell.alignment = { horizontal: 'center', vertical: 'middle' };
  headCell.fill = fills.accent;
  headCell.border = buildBorder();

  const expenseStart = renderTemplateEntriesSection(sheet, 'income', 3);
  renderTemplateEntriesSection(sheet, 'expense', expenseStart);

  sheet.columns = [
    { key: 'name', width: 24 },
    ...Array.from({ length: 12 }, () => ({ width: 10 })),
    { key: 'comment', width: 28 },
  ];

  for (const definition of Object.values(GLOBAL_SHEETS)) addGlobalSheet(workbook, definition, []);

  return workbook;
}
