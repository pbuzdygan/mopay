// Parses the Mopay import template without touching the database, so the
// validate endpoint can run the same parse as the import itself (dry run) and
// report structural problems with sheet/cell locations before any write.

import { MAX_SUBSCRIPTIONS, parseSubscription, subscriptionPriceScale, validDate } from './subscriptionInput.js';
import { GLOBAL_SHEETS, globalSheetTitle, ledgerExportTitle, NOTE_ONLY_TAG_FILL } from './workbookFormat.js';

export const TEMPLATE_MARKER = 'Mopay Import Template';
export const MONTH_COLUMNS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const NAME_MAX = 80;
const COMMENT_MAX = 240;
const GROUP_NAME_MAX = 40;
const COMMENT_COLUMN = 14; // Name + 12 months + Comment
const MAX_REPORTED_ISSUES = 20;
const SECTION_LABELS = ['Incomes', 'Expenses', 'Savings'];
const GROUP_HEADER = /^group\s*:\s*(.*)$/i;
const TEMPLATE_EXAMPLE_ENTRIES = new Set([
  'Example Income', 'Example Expense', 'Example Ungrouped Income', 'Example Ungrouped Expense',
]);
const TEMPLATE_EXAMPLE_GROUP = 'Example name';

export const clampText = (value, max = NAME_MAX) =>
  typeof value === 'string' ? value.trim().slice(0, max) : '';

export const getCellText = (value) => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return String(value);
  if (typeof value === 'object') {
    if ('richText' in value) return value.richText.map((chunk) => chunk.text).join('').trim();
    if ('text' in value) return String(value.text).trim();
    if ('result' in value) return getCellText(value.result);
  }
  return '';
};

// Ledger months use null for a blank cell. Savings uses its own blank-value rules.
export const readAmount = (raw, { blankValue = 0 } = {}) => {
  if (raw === null || raw === undefined) return { value: blankValue };
  if (typeof raw === 'number') return Number.isFinite(raw) ? { value: raw } : { error: 'is not a finite number' };
  if (raw instanceof Date) return { error: 'is a date, expected an amount' };
  if (typeof raw === 'object') {
    if ('formula' in raw || 'sharedFormula' in raw) {
      if (!('result' in raw) || raw.result === undefined) {
        return { error: 'is a formula without a calculated value; open and save the file in a spreadsheet app' };
      }
      if (raw.result && typeof raw.result === 'object' && 'error' in raw.result) return { error: `is a formula error (${raw.result.error})` };
      return readAmount(raw.result, { blankValue });
    }
    if ('richText' in raw || 'text' in raw) return readAmount(getCellText(raw), { blankValue });
    return { error: 'has an unsupported value' };
  }
  if (typeof raw !== 'string') return { error: 'has an unsupported value' };
  const text = raw.trim();
  if (text === '') return { value: blankValue };
  if (text === '-' || text === '–') return { value: null };
  // Accept spaces/non-breaking spaces as thousands separators and one decimal comma.
  const cleaned = text.replace(/[\s ]+/g, '').replace(',', '.');
  const parsed = /^[+-]?(\d+\.?\d*|\.\d+)$/.test(cleaned) ? Number(cleaned) : Number.NaN;
  return Number.isFinite(parsed) ? { value: parsed } : { error: `"${text.slice(0, 20)}" is not a number` };
};

const TAG_COLOR_HEX_TO_NAME = new Map([
  ['D9D9D9', 'grey'],
  ['FF0000', 'red'],
  ['FFC000', 'orange'],
  ['92D050', 'green'],
]);

const normalizeHex = (value) => {
  if (typeof value !== 'string') return null;
  let hex = value.replace('#', '').trim();
  if (hex.length === 8) hex = hex.slice(2);
  if (hex.length !== 6) return null;
  return hex.toUpperCase();
};

const getNoteText = (note) => {
  if (!note) return '';
  if (typeof note === 'string') return note.trim();
  if (typeof note === 'object') {
    if ('text' in note) return String(note.text ?? '').trim();
    if (Array.isArray(note.texts)) return note.texts.map((chunk) => chunk.text ?? '').join('').trim();
    if (Array.isArray(note.richText)) return note.richText.map((chunk) => chunk.text ?? '').join('').trim();
  }
  return '';
};

const getCellFillHex = (cell) => {
  const fill = cell?.fill;
  if (!fill || fill.type !== 'pattern') return null;
  const color = fill.fgColor;
  if (!color) return null;
  const hex = normalizeHex(color.argb || color.value || color.rgb);
  if (!hex || hex === 'FFFFFF') return null;
  return hex;
};

const parseTagFromCell = (cell, exported) => {
  const noteText = getNoteText(cell?.note);
  const fillHex = getCellFillHex(cell);
  const color = exported && fillHex === NOTE_ONLY_TAG_FILL ? 'none' : fillHex && (TAG_COLOR_HEX_TO_NAME.get(fillHex) ?? 'grey');
  if (!color && !noteText) return null;
  return { color: color ?? (noteText ? 'grey' : 'none'), text: noteText };
};

const columnLetter = (column) => {
  let letters = '';
  for (let n = column; n > 0; n = Math.floor((n - 1) / 26)) letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  return letters;
};
const cellAddress = (row, column) => `${columnLetter(column)}${row}`;

const textAt = (sheet, row, column) => getCellText(sheet.getCell(row, column).value);

const LEDGER_HEADER = ['Name', ...MONTH_COLUMNS];
const LEGACY_SUMMARY_HEADERS = ['Sum', 'Avg', 'Comment'];
const LEGACY_ROW_TYPE_COLUMN = 17;
const hasCellValue = (cell) => {
  const { value } = cell;
  return value != null && (typeof value !== 'string' || value.trim() !== '');
};

function exportCommentColumn(sheet, headerRow) {
  if (!LEDGER_HEADER.every((header, index) => textAt(sheet, headerRow, index + 1) === header)) return null;
  if (textAt(sheet, headerRow, COMMENT_COLUMN) === 'Comment') return COMMENT_COLUMN;
  if (LEGACY_SUMMARY_HEADERS.every((header, index) => textAt(sheet, headerRow, COMMENT_COLUMN + index) === header)) {
    return COMMENT_COLUMN + LEGACY_SUMMARY_HEADERS.length - 1;
  }
  return null;
}

function locateSections(sheet, exported) {
  const found = {};
  const labels = exported ? ['Incomes', 'Expenses'] : SECTION_LABELS;
  let from = 1;
  for (const label of labels) {
    for (let row = from; row <= sheet.rowCount; row += 1) {
      if (textAt(sheet, row, 1) !== label) continue;
      if (exported && !exportCommentColumn(sheet, row + 1)) continue;
      found[label] = row;
      from = row + 1;
      break;
    }
  }
  return found;
}

const isUngroupedName = (name) => !name || name.toLowerCase() === 'ungrouped';

function parseEntriesSection(sheet, label, sections, report, exported, legacyExport) {
  const items = [];
  const labelRow = sections[label];
  if (!labelRow) {
    report.warning(`${label} section not found; no ${label.toLowerCase()} will be imported`, sheet.name);
    return items;
  }
  const lastRow = exported && label === 'Incomes' ? sections.Expenses - 1 : sheet.rowCount;
  const stopLabels = new Set([`End of ${label}`, 'Total', ...SECTION_LABELS.filter((item) => item !== label)]);
  let row = labelRow + 1;
  const commentColumn = exported ? exportCommentColumn(sheet, row) : COMMENT_COLUMN;
  if (textAt(sheet, row, 1) === 'Name') row += 1;
  for (; row <= lastRow; row += 1) {
    const nameText = textAt(sheet, row, 1);
    const legacyType = legacyExport ? textAt(sheet, row, LEGACY_ROW_TYPE_COLUMN) : '';
    if (!exported && stopLabels.has(nameText)) break;
    // In earlier exports Q identifies the generated footer. Inserted rows can leave it blank.
    if (legacyType === 'Total' && nameText === 'Total') continue;
    const comment = clampText(textAt(sheet, row, commentColumn), COMMENT_MAX);
    const hasMonthData = () => MONTH_COLUMNS.some((_, index) => {
      const cell = sheet.getCell(row, index + 2);
      return hasCellValue(cell) || Boolean(cell.note);
    });
    const groupMatch = GROUP_HEADER.exec(nameText);
    if (groupMatch && (!exported || legacyType === 'Group' || legacyType === 'Ungrouped' ||
        (!legacyType && !comment && !hasMonthData()))) {
      const name = clampText(groupMatch[1], GROUP_NAME_MAX);
      const ungrouped = legacyType
        ? legacyType === 'Ungrouped'
        : !name || ((!exported || legacyExport) && isUngroupedName(name));
      items.push({ kind: 'group', name: ungrouped ? null : name });
      continue;
    }

    const months = [];
    const tags = {};
    MONTH_COLUMNS.forEach((month, index) => {
      const cell = sheet.getCell(row, 2 + index);
      const amount = readAmount(cell.value, { blankValue: null });
      if (amount.error) {
        if (nameText) report.error(`${month} amount ${amount.error}`, sheet.name, cellAddress(row, 2 + index));
        months.push(null);
        return;
      }
      months.push(amount.value);
      const tag = parseTagFromCell(cell, exported);
      if (tag) tags[month] = tag;
    });
    if (!nameText) {
      // A spacer has no input cells. A value of zero still needs an entry name.
      if (hasMonthData()) report.error('row has amounts but no name in column A', sheet.name, cellAddress(row, 1));
      else if (comment) report.error('row has a comment but no name in column A', sheet.name, cellAddress(row, 1));
      continue;
    }
    items.push({
      kind: 'entry',
      name: clampText(nameText, NAME_MAX),
      comment,
      months,
      tags,
      row,
    });
  }
  return items;
}

function parseSavingsSection(sheet, sections, report) {
  const savingsRow = sections.Savings;
  if (!savingsRow) return [];
  let lastRow = sheet.rowCount;
  for (let row = savingsRow + 1; row <= sheet.rowCount; row += 1) {
    if (textAt(sheet, row, 1) === 'End of Savings') {
      lastRow = row - 1;
      break;
    }
  }
  const startCols = [1, 4, 7, 10];
  const goals = [];
  const amountAt = (row, column) => {
    const amount = readAmount(sheet.getCell(row, column).value);
    if (amount.error) {
      report.error(`savings amount ${amount.error}`, sheet.name, cellAddress(row, column));
      return 0;
    }
    return amount.value ?? 0;
  };
  for (let row = savingsRow + 1; row <= lastRow; row += 1) {
    for (const startCol of startCols) {
      const title = textAt(sheet, row, startCol);
      if (!title || title === 'Target' || title === 'Name' || title === 'Total') continue;
      if (textAt(sheet, row + 1, startCol) !== 'Target'
        || textAt(sheet, row + 2, startCol) !== 'Name'
        || textAt(sheet, row + 2, startCol + 1) !== 'Value') continue;

      const targetCell = sheet.getCell(row + 1, startCol + 1);
      const rawTarget = targetCell.value;
      const noTarget = rawTarget == null || typeof rawTarget === 'string' && ['', '-', '–', '—'].includes(rawTarget.trim());
      const targetValue = noTarget ? null : amountAt(row + 1, startCol + 1);
      const items = [];
      for (let r = row + 3; r <= lastRow; r += 1) {
        const nameText = textAt(sheet, r, startCol);
        if (nameText === 'Total') break;
        // The next goal table stacked below in the same column starts a new goal.
        if (textAt(sheet, r + 1, startCol) === 'Target' && textAt(sheet, r + 2, startCol) === 'Name') break;
        const value = amountAt(r, startCol + 1);
        // Empty rows (no name, zero or no value) are ignored.
        if (!nameText && !value) continue;
        items.push({ name: clampText(nameText, NAME_MAX), value });
      }
      goals.push({ name: clampText(title, NAME_MAX), targetValue, items });
    }
  }
  return goals;
}

const rowHasValues = (sheet, row, columns) =>
  Array.from({ length: columns }, (_, i) => sheet.getCell(row, i + 1).value)
    .some(value => value != null && (typeof value !== 'string' || value.trim() !== ''));

function parseGlobalSheet(sheet, definition, report, parseRows) {
  const title = globalSheetTitle(definition.name);
  const marker = textAt(sheet, 1, 1);
  if (marker !== title && marker !== `${title} 2`) {
    report.error('keep the worksheet title', sheet.name, 'A1');
    return [];
  }
  const legacy = definition.legacyHeaders?.every((header, index) => textAt(sheet, 3, index + 1) === header) &&
    (definition.legacyHeaders.length === definition.headers.length || !textAt(sheet, 3, definition.headers.length));
  const headers = legacy ? definition.legacyHeaders : definition.headers;
  if (headers.some((header, index) => {
    if (textAt(sheet, 3, index + 1) === header) return false;
    report.error(`expected column "${header}"`, sheet.name, cellAddress(3, index + 1));
    return true;
  })) return [];
  return parseRows(sheet, report, legacy);
}

function parseGlobalSavings(sheet, report) {
  const goals = new Map();
  const items = [];
  const fail = (row, column, message) => report.error(message, sheet.name, cellAddress(row, column));
  for (let row = 4; row <= sheet.rowCount; row += 1) {
    if (!rowHasValues(sheet, row, GLOBAL_SHEETS.savings.headers.length)) continue;
    const type = textAt(sheet, row, 1).toLowerCase();
    const key = textAt(sheet, row, 2);
    const name = textAt(sheet, row, 3);
    const target = sheet.getCell(row, 4).value;
    const itemName = textAt(sheet, row, 5);
    const amount = sheet.getCell(row, 6).value;
    if (!key || key.length > 80) {
      fail(row, 2, 'enter a Goal key of up to 80 characters');
      continue;
    }
    if (type === 'goal') {
      if (!name || name.length > NAME_MAX) fail(row, 3, 'enter a goal name of up to 80 characters');
      if (itemName || amount != null && amount !== '') fail(row, itemName ? 5 : 6, 'put item data on an Item row');
      if (goals.has(key)) {
        fail(row, 2, 'Goal key already declared');
        continue;
      }
      const parsed = readAmount(target);
      if (parsed.error) fail(row, 4, parsed.error);
      goals.set(key, { name, targetValue: target == null || target === '' ? null : parsed.value, items: [] });
    } else if (type === 'item') {
      if (name || target != null && target !== '') fail(row, name ? 3 : 4, 'put goal data on a Goal row');
      if (itemName.length > NAME_MAX) fail(row, 5, 'item name can contain up to 80 characters');
      const parsed = readAmount(amount);
      if (parsed.error || parsed.value === null || amount == null || typeof amount === 'string' && !amount.trim()) {
        fail(row, 6, parsed.error ?? 'enter an amount');
      }
      items.push({ row, key, name: itemName, value: parsed.value });
    } else {
      fail(row, 1, 'enter Goal or Item');
    }
  }
  for (const { row, key, ...item } of items) {
    const goal = goals.get(key);
    if (goal) goal.items.push(item);
    else fail(row, 2, 'Goal key does not reference a Goal row');
  }
  return [...goals.values()];
}

const subscriptionColumns = {
  name: 1, kind: 2, cycleMonths: 3, startOn: 4, priceMinor: 5, firstChargeOn: 6,
  cancelBy: 7, trialEndsOn: 8, manageUrl: 9, notes: 10, cancelledOn: 11, currency: 12,
};

function parseGlobalSubscriptions(sheet, report, legacy) {
  const subscriptions = [];
  for (let row = 4; row <= sheet.rowCount; row += 1) {
    if (!rowHasValues(sheet, row, GLOBAL_SHEETS.subscriptions.headers.length)) continue;
    const fail = (field, message) =>
      report.error(message, sheet.name, cellAddress(row, subscriptionColumns[field] ?? 1));
    const text = (field) => textAt(sheet, row, subscriptionColumns[field]);
    const date = (field) => {
      const raw = sheet.getCell(row, subscriptionColumns[field]).value;
      const value = raw instanceof Date && Number.isFinite(raw.getTime())
        ? raw.toISOString().slice(0, 10)
        : raw == null || typeof raw === 'string' ? text(field) : '#invalid';
      return value || null;
    };
    const rawCurrency = sheet.getCell(row, subscriptionColumns.currency).value;
    if (legacy && rawCurrency != null && rawCurrency !== '') {
      fail('currency', 'Use the current template to enter a currency.');
      continue;
    }
    const currency = rawCurrency == null ? 'PLN'
      : typeof rawCurrency === 'string' ? rawCurrency.trim().toUpperCase() || 'PLN' : null;
    const scale = subscriptionPriceScale(currency);
    const price = text('priceMinor').replace(/[\s ]/g, '').replace(',', '.');
    const match = (scale === 1 ? /^(\d+)$/ : /^(\d+)(?:\.(\d{1,2}))?$/).exec(price);
    const rawPrice = sheet.getCell(row, subscriptionColumns.priceMinor).value;
    const hasPrice = rawPrice != null && (typeof rawPrice !== 'string' || rawPrice.trim() !== '');
    const priceMinor = !hasPrice ? null : match
      ? scale * Number(match[1]) + Number((match[2] ?? '').padEnd(2, '0'))
      : NaN;
    const cancelledOn = date('cancelledOn');
    if (cancelledOn && !validDate(cancelledOn)) fail('cancelledOn', 'enter a calendar date as YYYY-MM-DD');
    const parsed = parseSubscription({
      name: text('name'), kind: text('kind').toLowerCase(), cycleMonths: Number(text('cycleMonths')),
      priceMinor, currency, startOn: date('startOn'), firstChargeOn: date('firstChargeOn'),
      cancelBy: date('cancelBy'), trialEndsOn: date('trialEndsOn'),
      manageUrl: text('manageUrl') || null, notes: text('notes'),
    }, null, null, { restore: true });
    if (parsed.error) fail(parsed.field, parsed.error);
    else {
      subscriptions.push({ ...parsed.value, cancelledOn });
      if (subscriptions.length === MAX_SUBSCRIPTIONS + 1) fail('name', `at most ${MAX_SUBSCRIPTIONS} subscriptions are allowed`);
    }
  }
  return subscriptions;
}

function createReport() {
  const errors = [];
  const warnings = [];
  let errorCount = 0;
  return {
    errors,
    warnings,
    get errorCount() { return errorCount; },
    error(message, sheet, cell) {
      errorCount += 1;
      if (errors.length < MAX_REPORTED_ISSUES) errors.push({ sheet, cell, message });
    },
    warning(message, sheet) {
      if (warnings.length < MAX_REPORTED_ISSUES) warnings.push({ sheet, message });
    },
  };
}

function exampleWarnings(sheet, incomes, expenses, goals, report) {
  const leftovers = [];
  for (const item of [...incomes, ...expenses]) {
    if (item.kind === 'entry' && TEMPLATE_EXAMPLE_ENTRIES.has(item.name)) leftovers.push(`entry "${item.name}"`);
    if (item.kind === 'group' && item.name === TEMPLATE_EXAMPLE_GROUP) leftovers.push(`group "${item.name}"`);
  }
  for (const goal of goals) {
    if (goal.name === TEMPLATE_EXAMPLE_GROUP) leftovers.push(`savings goal "${goal.name}"`);
  }
  if (leftovers.length) {
    report.warning(`template example rows will be imported as real data: ${[...new Set(leftovers)].join(', ')}. Delete them if not needed.`, sheet.name);
  }
}

/**
 * Parses every worksheet of an import workbook.
 * Returns { ok: true, years: [{ year, sheet, incomes, expenses, goals, counts }], warnings }
 * or { ok: false, message, errors, errorCount, warnings }.
 */
export function parseImportTemplate(workbook) {
  const report = createReport();
  const years = [];
  const globals = { savings: [], subscriptions: [] };
  const seenGlobal = new Set();
  const legacySavings = [];
  const sheets = workbook.worksheets ?? [];
  if (!sheets.length) report.error('the file contains no worksheets');
  for (const sheet of sheets) {
    const name = String(sheet.name ?? '').trim();
    const globalKey = Object.keys(GLOBAL_SHEETS).find(key => GLOBAL_SHEETS[key].name.toLowerCase() === name.toLowerCase());
    if (globalKey) {
      const definition = GLOBAL_SHEETS[globalKey];
      if (seenGlobal.has(globalKey)) report.error(`only one ${definition.name} sheet is allowed`, name);
      else {
        seenGlobal.add(globalKey);
        globals[globalKey] = parseGlobalSheet(sheet, definition, report,
          globalKey === 'savings' ? parseGlobalSavings : parseGlobalSubscriptions);
      }
      continue;
    }
    if (!/^\d{4}$/.test(name)) {
      report.error(name.toUpperCase() === 'YYYY'
        ? 'rename sheet "YYYY" to the year it contains, for example 2026'
        : `sheet name "${name}" is not a year; use a four-digit year, Savings or Subscriptions`, name);
      continue;
    }
    if (years.some((item) => item.year === Number(name))) {
      report.error(`year ${name} appears in more than one sheet`, name);
      continue;
    }
    const marker = textAt(sheet, 1, 1);
    const legacyExport = marker === `Mopay Export 2 - ${name}`;
    const exported = legacyExport || marker === ledgerExportTitle(name);
    if (!exported && marker !== TEMPLATE_MARKER) {
      report.error(`cell A1 must contain "${TEMPLATE_MARKER}" (keep the template title row)`, name, 'A1');
      continue;
    }
    const sections = locateSections(sheet, exported);
    if (exported && (!sections.Incomes || !sections.Expenses)) {
      report.error('keep the Incomes and Expenses section labels and column headers', name);
      continue;
    }
    if (!sections.Incomes && !sections.Expenses && !sections.Savings) {
      report.error('no Incomes, Expenses or Savings section label found in column A', name);
      continue;
    }
    const incomes = parseEntriesSection(sheet, 'Incomes', sections, report, exported, legacyExport);
    const expenses = parseEntriesSection(sheet, 'Expenses', sections, report, exported, legacyExport);
    const goals = parseSavingsSection(sheet, sections, report);
    if (!exported) exampleWarnings(sheet, incomes, expenses, goals, report);
    if (goals.length) legacySavings.push({ year: Number(name), goals });
    const countGroups = (items) => new Set(items.filter((item) => item.kind === 'group' && item.name).map((item) => item.name)).size;
    years.push({
      year: Number(name),
      exported,
      incomes,
      expenses,
      counts: {
        incomes: incomes.filter((item) => item.kind === 'entry').length,
        expenses: expenses.filter((item) => item.kind === 'entry').length,
        groups: countGroups(incomes) + countGroups(expenses),
      },
    });
  }
  if (legacySavings.length) {
    if (globals.savings.length) {
      report.error('keep Savings in either the Savings sheet or legacy year sections', 'Savings');
    } else {
      globals.savings = legacySavings.flatMap(({ goals }) => goals);
      report.warning(`Legacy Savings from ${legacySavings.map(({ year }) => year).join(', ')} will be imported as one global collection.`, 'Savings');
    }
  }
  if (report.errorCount) {
    const hidden = report.errorCount - report.errors.length;
    return {
      ok: false,
      message: `The file cannot be imported: ${report.errorCount} problem${report.errorCount === 1 ? '' : 's'} found${hidden > 0 ? ` (first ${report.errors.length} shown)` : ''}.`,
      errors: report.errors,
      errorCount: report.errorCount,
      warnings: report.warnings,
    };
  }
  return { ok: true, years, globals, warnings: report.warnings };
}

// Builds the bounded JSON body returned for an unusable template.
export const templateErrorBody = (result) => ({
  ok: false,
  error: 'INVALID_TEMPLATE',
  message: result.message,
  issues: result.errors,
  issueCount: result.errorCount,
  warnings: result.warnings,
});
