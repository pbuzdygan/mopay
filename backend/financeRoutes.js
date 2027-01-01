import express from 'express';
import ExcelJS from 'exceljs';
import { loadImportWorkbook } from './importParser.js';
import { parseImportTemplate, templateErrorBody } from './importTemplate.js';
import { IMPORT_LIMITS } from './importLimits.js';
import { createImportRevision, workbookDigest } from './importRevisions.js';
import { exportYearsToWorkbook, exportImportTemplateWorkbook } from './export.js';
import { encryptNumber, decryptToNumber } from './encryption.js';
import { prepareSubscriptionInsert, subscriptionsRouter } from './subscriptions.js';
import { MAX_SUBSCRIPTIONS } from './subscriptionInput.js';


const workbookJobs = { importInProgress: false, exportInProgress: false };

export function createFinanceRouter(db, {
  onExport = (_req, _res, next) => next(),
  canContinue = () => true,
  ownerId,
  keyMismatch = false,
} = {}) {
  const app = express.Router();
  const isSqliteBusyError = (err) => {
    if (!err) return false;
    const code = typeof err === 'object' && 'code' in err ? err.code : null;
    if (code === 'SQLITE_BUSY' || code === 'SQLITE_BUSY_SNAPSHOT' || code === 'SQLITE_LOCKED') return true;
    const msg = err instanceof Error ? err.message : String(err);
    return msg.includes('SQLITE_BUSY') || msg.includes('SQLITE_LOCKED');
  };

  const respondSqliteBusy = (res) =>
    res.status(503).json({
      ok: false,
      error: 'SQLITE_BUSY',
      message:
        'Database is busy/locked (SQLITE_BUSY). Please retry in a moment. Recommended: single Mopay process per DB file; avoid NAS/sync storage for the DB.',
    });

  const guardKeyMismatch = (res) => {
    if (!keyMismatch) return false;
    res.status(409).json({
      error: 'ENCRYPTION_KEY_MISMATCH',
      message: 'Restore the previous APP_ENC_KEY to access financial data.',
    });
    return true;
  };

  const MONTH_COLUMNS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const MONTH_COLUMNS_SQL = MONTH_COLUMNS.map((column) => `"${column}"`).join(', ');
  // The schema defaults months to zero, so insert NULL for a blank ledger.
  const BLANK_MONTHS_SQL = MONTH_COLUMNS.map(() => 'NULL').join(', ');
  const TAG_COLORS = new Set(['none', 'grey', 'green', 'orange', 'red']);
  const MONTH_COLUMN_SET = new Set(MONTH_COLUMNS);
  const ENTRY_NAME_MAX_LEN = 80;
  const ENTRY_COMMENT_MAX_LEN = 240;
  const MAX_EXPORT_YEARS = 100;

  const clampText = (value, max = 80) =>
    typeof value === 'string' ? value.trim().slice(0, max) : '';

  const normalizeEntryName = (value) => {
    if (typeof value !== 'string') return { ok: false, error: 'Invalid name' };
    const trimmed = clampText(value, ENTRY_NAME_MAX_LEN);
    if (!trimmed) return { ok: false, error: 'Invalid name' };
    return { ok: true, value: trimmed };
  };

  const normalizeEntryComment = (value) => {
    if (value === null) return { ok: true, value: null };
    if (typeof value !== 'string') return { ok: false, error: 'Invalid comment' };
    return { ok: true, value: clampText(value, ENTRY_COMMENT_MAX_LEN) };
  };

  const normalizeEntrySortIndex = (value) => {
    let parsed = Number.NaN;
    if (typeof value === 'number') parsed = value;
    else if (typeof value === 'string' && value.trim() !== '') parsed = Number(value.trim());
    if (!Number.isInteger(parsed) || parsed < 0) return { ok: false, error: 'Invalid sort_index' };
    return { ok: true, value: parsed };
  };

  const normalizeEntryMonthValue = (month, value) => {
    if (!MONTH_COLUMN_SET.has(month)) return { ok: false, error: `Invalid month field: ${month}` };
    if (value === null || value === '-' || value === '–') return { ok: true, value: null };

    let parsed = Number.NaN;
    if (typeof value === 'number') {
      parsed = value;
    } else if (typeof value === 'string') {
      const cleaned = value.trim().replace(',', '.');
      if (!cleaned) return { ok: false, error: `Invalid ${month}` };
      parsed = Number(cleaned);
    } else {
      return { ok: false, error: `Invalid ${month}` };
    }

    if (!Number.isFinite(parsed)) return { ok: false, error: `Invalid ${month}` };
    return { ok: true, value: parsed };
  };

  function respondImportLimit(res, error) {
    const status = {
      IMPORT_LIMIT_EXCEEDED: 413,
      IMPORT_BUSY: 429,
      IMPORT_TIMEOUT: 408,
    }[error?.code];
    if (typeof status !== 'number') return false;
    if (status === 429) res.setHeader('Retry-After', '1');
    const messages = {
      IMPORT_LIMIT_EXCEEDED: 'The file exceeds import limits. Split it into smaller files or remove unused worksheets and media.',
      IMPORT_BUSY: 'Another file is being checked. Please wait and try again.',
      IMPORT_TIMEOUT: 'Import took too long. Try a smaller file.',
    };
    res.status(status).json({ ok: false, error: error.code, message: messages[error.code] });
    return true;
  }

  const IMPORT_FILE_NAME_MAX = 255;
  // The browser-provided name is only a type hint (content is fully checked), so
  // any .xlsx name is accepted, e.g. "mopay_import_template (1).xlsx".
  const isImportFileName = (name) =>
    typeof name === 'string' && name.length <= IMPORT_FILE_NAME_MAX && /\.xlsx$/i.test(name.trim());

  const clearYearData = (yearId) => {
    db.prepare('DELETE FROM entries WHERE owner_id = @ownerId AND year_id=?').run({ ownerId }, yearId);
    db.prepare('DELETE FROM entry_groups WHERE owner_id = @ownerId AND year_id=?').run({ ownerId }, yearId);
  };

  const getYearRow = (yearValue) => {
    const numericYear = Number(yearValue);
    if (!Number.isInteger(numericYear)) return null;
    return db.prepare('SELECT id FROM years WHERE owner_id = @ownerId AND year=?').get({ ownerId }, numericYear);
  };


  app.use('/api', (req, res, next) => {
    if (req.path === '/encryption/status' || !guardKeyMismatch(res)) next();
  });

  app.use('/api/subscriptions', subscriptionsRouter(db, ownerId, guardKeyMismatch));

  // Years
  const createYear = db.transaction((year, basedOnYear) => {
    const source = basedOnYear === undefined ? null : getYearRow(basedOnYear);
    if (basedOnYear !== undefined && !source) return 'source-not-found';

    const result = db.prepare('INSERT INTO years(owner_id, year) VALUES (@ownerId, ?) ON CONFLICT(owner_id, year) DO NOTHING').run({ ownerId }, year);
    if (result.changes === 0) return 'duplicate';
    if (!source) return 'created';

    const yearId = result.lastInsertRowid;
    const groupIds = new Map();
    const groups = db.prepare('SELECT id, type, name, sort_index FROM entry_groups WHERE owner_id = @ownerId AND year_id=? ORDER BY id').all({ ownerId }, source.id);
    const insertGroup = db.prepare('INSERT INTO entry_groups(owner_id, type, name, year_id, sort_index) VALUES (@ownerId, ?, ?, ?, ?)');
    for (const group of groups) {
      const newGroup = insertGroup.run({ ownerId }, group.type, group.name, yearId, group.sort_index);
      groupIds.set(group.id, newGroup.lastInsertRowid);
    }

    const insertEntry = db.prepare(
      `INSERT INTO entries(owner_id, type, name, year_id, group_id, comment, sort_index, ${MONTH_COLUMNS_SQL})
       VALUES (@ownerId, ?, ?, ?, ?, ?, ?, ${BLANK_MONTHS_SQL})`
    );
    const entries = db.prepare('SELECT type, name, group_id, comment, sort_index FROM entries WHERE owner_id = @ownerId AND year_id=? ORDER BY id').all({ ownerId }, source.id);
    for (const entry of entries) {
      insertEntry.run({ ownerId }, entry.type, entry.name, yearId, groupIds.get(entry.group_id) ?? null, entry.comment, entry.sort_index);
    }
    return 'created';
  });

  app.get('/api/years', (req,res)=>{
    if (guardKeyMismatch(res)) return;
    const years = db.prepare('SELECT year FROM years WHERE owner_id = @ownerId ORDER BY year ASC').all({ ownerId }).map(r=>r.year);
    res.json({ years });
  });
  app.get('/api/years/exists', (req,res)=>{
    if (guardKeyMismatch(res)) return;
    const c = db.prepare('SELECT COUNT(1) c FROM years WHERE owner_id = @ownerId').get({ ownerId }).c;
    res.json({ hasAny: c > 0 });
  });
  app.post('/api/years', (req,res)=>{
    if (guardKeyMismatch(res)) return;
    const { year, basedOnYear } = req.body || {};
    if (!Number.isInteger(year) || String(year).length !== 4) return res.status(400).json({ error: 'Invalid year' });
    if (basedOnYear !== undefined && (!Number.isInteger(basedOnYear) || String(basedOnYear).length !== 4)) {
      return res.status(400).json({ error: 'Invalid source year' });
    }
    try {
      const result = createYear.immediate(year, basedOnYear);
      if (result === 'source-not-found') return res.status(404).json({ error: 'Source year not found' });
      if (result === 'duplicate') return res.status(409).json({ error: 'Year already in database' });
      res.json({ ok: true });
    } catch (e) {
      if (isSqliteBusyError(e)) return respondSqliteBusy(res);
      throw e;
    }
  });
  app.delete('/api/years', (req,res)=>{
    if (guardKeyMismatch(res)) return;
    const { years } = req.body;
    if (!Array.isArray(years) || years.length===0) return res.status(400).json({ error: 'No years provided' });
    const found = db.prepare(`DELETE FROM years WHERE owner_id = @ownerId
      AND year IN (${years.map(() => '?').join(',')}) RETURNING year`).all({ ownerId }, ...years);
    res.json({ ok: true, removedYears: found.map(x=>x.year) });
  });

  // Entry groups
  app.get('/api/entry-groups', (req, res) => {
    if (guardKeyMismatch(res)) return;
    const { type, year } = req.query;
    if (!['income', 'expense'].includes(type)) return res.status(400).json({ error: 'Invalid type' });
    const yr = getYearRow(year);
    if (!yr) {
      if (!Number.isInteger(Number(year))) return res.status(400).json({ error: 'Invalid year' });
      return res.json({ groups: [] });
    }
    const rows = db
      .prepare(
        `SELECT id, name, sort_index AS sortIndex
         FROM entry_groups
         WHERE owner_id = @ownerId AND year_id=? AND type=?
         ORDER BY sort_index, id`
      )
      .all({ ownerId }, yr.id, type);
    res.json({ groups: rows });
  });

  app.post('/api/entry-groups', (req, res) => {
    if (guardKeyMismatch(res)) return;
    const { type, year, name } = req.body || {};
    if (!['income', 'expense'].includes(type)) return res.status(400).json({ error: 'Invalid type' });
    const yr = getYearRow(year);
    if (!yr) return res.status(404).json({ error: 'Year not found' });
    const trimmed = clampText(name ?? '', 40);
    if (!trimmed) return res.status(400).json({ error: 'Invalid name' });
    const mx = db
      .prepare('SELECT COALESCE(MAX(sort_index),0) mx FROM entry_groups WHERE owner_id = @ownerId AND year_id=? AND type=?')
      .get({ ownerId }, yr.id, type)?.mx;
    const info = db
      .prepare('INSERT INTO entry_groups(owner_id, type,name,year_id,sort_index) VALUES (@ownerId, ?,?,?,?)')
      .run({ ownerId }, type, trimmed, yr.id, Number(mx ?? 0) + 1);
    res.json({ ok: true, id: info.lastInsertRowid });
  });

  app.patch('/api/entry-groups/order', (req, res) => {
    if (guardKeyMismatch(res)) return;
    const { type, year, orderedIds } = req.body || {};
    if (!['income', 'expense'].includes(type)) return res.status(400).json({ error: 'Invalid type' });
    if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
      return res.status(400).json({ error: 'Invalid orderedIds' });
    }
    const yr = getYearRow(year);
    if (!yr) return res.status(404).json({ error: 'Year not found' });
    const ids = orderedIds.map((v) => Number(v)).filter((v) => Number.isInteger(v));
    if (ids.length !== orderedIds.length) return res.status(400).json({ error: 'Invalid orderedIds' });
    const existing = db
      .prepare('SELECT id FROM entry_groups WHERE owner_id = @ownerId AND year_id=? AND type=? ORDER BY sort_index, id')
      .all({ ownerId }, yr.id, type)
      .map((row) => row.id);
    if (existing.length !== ids.length) return res.status(400).json({ error: 'Invalid orderedIds' });
    const existingSet = new Set(existing);
    if (ids.some((id) => !existingSet.has(id))) {
      return res.status(400).json({ error: 'Invalid orderedIds' });
    }
    const tx = db.transaction((order) => {
      const stmt = db.prepare('UPDATE entry_groups SET sort_index=? WHERE owner_id = @ownerId AND id=?');
      order.forEach((id, idx) => stmt.run({ ownerId }, idx + 1, id));
    });
    tx(ids);
    res.json({ ok: true });
  });

  app.patch('/api/entry-groups/:id', (req, res) => {
    if (guardKeyMismatch(res)) return;
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid id' });
    const { name, sortIndex } = req.body || {};
    const sets = [];
    const vals = [];
    if (name !== undefined) {
      const trimmed = clampText(name ?? '', 40);
      if (!trimmed) return res.status(400).json({ error: 'Invalid name' });
      sets.push('name=?');
      vals.push(trimmed);
    }
    if (sortIndex !== undefined) {
      const idx = Number(sortIndex);
      if (!Number.isFinite(idx)) return res.status(400).json({ error: 'Invalid sortIndex' });
      sets.push('sort_index=?');
      vals.push(Math.max(0, Math.floor(idx)));
    }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
    vals.push(id);
    const info = db.prepare(`UPDATE entry_groups SET ${sets.join(', ')} WHERE owner_id = @ownerId AND id=?`).run({ ownerId }, ...vals);
    res.json({ ok: true, updated: info.changes });
  });

  app.delete('/api/entry-groups', (req, res) => {
    if (guardKeyMismatch(res)) return;
    const { ids } = req.body || {};
    if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: 'No ids' });
    const normalizedIds = ids.map((v) => Number(v)).filter((v) => Number.isInteger(v));
    if (normalizedIds.length === 0) return res.status(400).json({ error: 'No ids' });

    const tx = db.transaction((list) => {
      db.prepare(`UPDATE entries SET group_id=NULL WHERE owner_id = @ownerId AND group_id IN (${list.map(() => '?').join(',')})`).run({ ownerId }, ...list);
      db.prepare(`DELETE FROM entry_groups WHERE owner_id = @ownerId AND id IN (${list.map(() => '?').join(',')})`).run({ ownerId }, ...list);
    });
    tx(normalizedIds);
    res.json({ ok: true });
  });

  // Entries
  app.get('/api/entries', (req,res)=>{
    if (guardKeyMismatch(res)) return;
    const { type, year } = req.query;
    if (!['income','expense'].includes(type)) return res.status(400).json({ error: 'Invalid type' });
    const y = Number(year);
    if (!Number.isInteger(y)) return res.status(400).json({ error: 'Invalid year' });
    const yr = db.prepare('SELECT id FROM years WHERE owner_id = @ownerId AND year=?').get({ ownerId }, y);
    if (!yr) return res.json({ entries: [] });
    const rows = db.prepare(
      `SELECT e.id, e.name, e.comment, e.group_id AS groupId, e.sort_index,
              e.Jan, e.Feb, e.Mar, e.Apr, e.May, e.Jun, e.Jul, e.Aug, e.Sep, e.Oct, e.Nov, e."Dec" as Decm
       FROM entries e
       LEFT JOIN entry_groups g ON g.id = e.group_id AND g.owner_id = e.owner_id
       WHERE e.owner_id = @ownerId AND e.type=? AND e.year_id=?
       ORDER BY (e.group_id IS NULL) ASC, g.sort_index ASC, g.id ASC, e.sort_index ASC, e.id ASC`
    ).all({ ownerId }, type, yr.id);
    const toNumberOrNull = (value) => (value === null || value === undefined ? null : decryptToNumber(value));
    const decrypted = rows.map((row)=>({
      ...row,
      Jan: toNumberOrNull(row.Jan),
      Feb: toNumberOrNull(row.Feb),
      Mar: toNumberOrNull(row.Mar),
      Apr: toNumberOrNull(row.Apr),
      May: toNumberOrNull(row.May),
      Jun: toNumberOrNull(row.Jun),
      Jul: toNumberOrNull(row.Jul),
      Aug: toNumberOrNull(row.Aug),
      Sep: toNumberOrNull(row.Sep),
      Oct: toNumberOrNull(row.Oct),
      Nov: toNumberOrNull(row.Nov),
      Decm: toNumberOrNull(row.Decm),
    }));
    res.json({ entries: decrypted });
  });
  app.post('/api/entries', (req,res)=>{
    if (guardKeyMismatch(res)) return;
    const { type, year, name, groupId } = req.body;
    if (!['income','expense'].includes(type)) return res.status(400).json({ error: 'Invalid payload' });
    const normalizedNameResult = normalizeEntryName(name);
    if (!normalizedNameResult.ok) return res.status(400).json({ error: normalizedNameResult.error });
    const yr = db.prepare('SELECT id FROM years WHERE owner_id = @ownerId AND year=?').get({ ownerId }, year);
    if (!yr) return res.status(404).json({ error: 'Year not found' });
    const normalizedGroupId = groupId === null || groupId === undefined ? null : Number(groupId);
    if (normalizedGroupId !== null && !Number.isInteger(normalizedGroupId)) {
      return res.status(400).json({ error: 'Invalid groupId' });
    }
    if (normalizedGroupId !== null) {
      const group = db
        .prepare('SELECT id FROM entry_groups WHERE owner_id = @ownerId AND id=? AND year_id=? AND type=?')
        .get({ ownerId }, normalizedGroupId, yr.id, type);
      if (!group) return res.status(404).json({ error: 'Group not found' });
    }
    const mxRow =
      normalizedGroupId === null
        ? db
            .prepare('SELECT COALESCE(MAX(sort_index),0) mx FROM entries WHERE owner_id = @ownerId AND year_id=? AND type=? AND group_id IS NULL')
            .get({ ownerId }, yr.id, type)
        : db
            .prepare('SELECT COALESCE(MAX(sort_index),0) mx FROM entries WHERE owner_id = @ownerId AND year_id=? AND type=? AND group_id=?')
            .get({ ownerId }, yr.id, type, normalizedGroupId);
    const mx = mxRow?.mx ?? 0;
    const stmt = db.prepare(
      `INSERT INTO entries(owner_id, type, name, year_id, group_id, sort_index, ${MONTH_COLUMNS_SQL})
       VALUES (@ownerId, ?, ?, ?, ?, ?, ${BLANK_MONTHS_SQL})`
    );
    const info = stmt.run({ ownerId }, type, normalizedNameResult.value, yr.id, normalizedGroupId, Number(mx) + 1);
    res.json({ ok: true, id: info.lastInsertRowid });
  });

  const normalizeMonth = (month) => {
    if (typeof month !== 'string') return null;
    const match = MONTH_COLUMNS.find((m) => m.toLowerCase() === month.toLowerCase());
    return match ?? null;
  };

  app.get('/api/tags', (req,res)=>{
    if (guardKeyMismatch(res)) return;
    const y = Number(req.query.year);
    if (!Number.isInteger(y)) return res.status(400).json({ error: 'Invalid year' });
    const rows = db.prepare(
      `SELECT t.id, t.entry_id as entryId, t.month, t.color, t.text
       FROM entry_tags t
       JOIN entries e ON e.id = t.entry_id AND e.owner_id = t.owner_id
       JOIN years y ON y.id = e.year_id AND y.owner_id = e.owner_id
       WHERE t.owner_id = @ownerId AND y.year=?`
    ).all({ ownerId }, y);
    res.json({ tags: rows });
  });

  app.post('/api/tags', (req,res)=>{
    if (guardKeyMismatch(res)) return;
    const { entryId, month, color, text } = req.body || {};
    if (!Number.isInteger(entryId)) return res.status(400).json({ error: 'Invalid entryId' });
    const normalizedMonth = normalizeMonth(month);
    if (!normalizedMonth) return res.status(400).json({ error: 'Invalid month' });
    if (typeof color !== 'string' || !TAG_COLORS.has(color)) return res.status(400).json({ error: 'Invalid color' });
    const entry = db.prepare('SELECT id FROM entries WHERE owner_id = @ownerId AND id=?').get({ ownerId }, entryId);
    if (!entry) return res.status(404).json({ error: 'Entry not found' });
    const tagText = clampText(text ?? '', 200);
    db.prepare(
      `INSERT INTO entry_tags(owner_id, entry_id, month, color, text, created_at, updated_at)
       VALUES (@ownerId, @entryId, @month, @color, @text, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT(entry_id, month)
       DO UPDATE SET color=excluded.color, text=excluded.text, updated_at=CURRENT_TIMESTAMP`
    ).run({ ownerId, entryId, month: normalizedMonth, color, text: tagText });
    res.json({ ok: true });
  });

  app.delete('/api/tags', (req,res)=>{
    if (guardKeyMismatch(res)) return;
    const entryId = Number(req.query.entryId);
    const normalizedMonth = normalizeMonth(req.query.month);
    if (!Number.isInteger(entryId)) return res.status(400).json({ error: 'Invalid entryId' });
    if (!normalizedMonth) return res.status(400).json({ error: 'Invalid month' });
    db.prepare('DELETE FROM entry_tags WHERE owner_id = @ownerId AND entry_id=? AND month=?').run({ ownerId }, entryId, normalizedMonth);
    res.json({ ok: true });
  });

  function normalizeEntrySortIndexes(yearId, type, groupId) {
    const ids =
      groupId === null || groupId === undefined
        ? db
            .prepare(
              'SELECT id FROM entries WHERE owner_id = @ownerId AND year_id=? AND type=? AND group_id IS NULL ORDER BY sort_index, id'
            )
            .all({ ownerId }, yearId, type)
            .map((row) => row.id)
        : db
            .prepare(
              'SELECT id FROM entries WHERE owner_id = @ownerId AND year_id=? AND type=? AND group_id=? ORDER BY sort_index, id'
            )
            .all({ ownerId }, yearId, type, groupId)
            .map((row) => row.id);
    const stmt = db.prepare('UPDATE entries SET sort_index=? WHERE owner_id = @ownerId AND id=?');
    let i = 1;
    for (const id of ids) {
      stmt.run({ ownerId }, i++, id);
    }
  }

  app.patch('/api/entries/:id', (req,res)=>{
    if (guardKeyMismatch(res)) return;
    const { id } = req.params;
    const payload = req.body || {};
    const entryId = Number(id);
    if (!Number.isInteger(entryId)) return res.status(400).json({ error: 'Invalid id' });

    let groupChange = null;
    const patchGroup = ('groupId' in payload) || ('group_id' in payload);
    if (patchGroup) {
      const newGroupRaw = 'groupId' in payload ? payload.groupId : payload.group_id;
      const newGroupId = newGroupRaw === null || newGroupRaw === undefined ? null : Number(newGroupRaw);
      if (newGroupId !== null && !Number.isInteger(newGroupId)) {
        return res.status(400).json({ error: 'Invalid groupId' });
      }

      const entry = db
        .prepare('SELECT id, year_id AS yearId, type, group_id AS groupId FROM entries WHERE owner_id = @ownerId AND id=?')
        .get({ ownerId }, entryId);
      if (!entry) return res.status(404).json({ error: 'Entry not found' });

      if (newGroupId !== null) {
        const group = db
          .prepare('SELECT id FROM entry_groups WHERE owner_id = @ownerId AND id=? AND year_id=? AND type=?')
          .get({ ownerId }, newGroupId, entry.yearId, entry.type);
        if (!group) return res.status(404).json({ error: 'Group not found' });
      }

      if ((entry.groupId ?? null) !== newGroupId) {
        groupChange = { entry, newGroupId };
      }
    }

    const fields = ['name','comment','sort_index','Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    const sets = [], vals = [];
    for (const f of fields) if (f in payload) {
      const col = (f==='Dec') ? '"Dec"' : f;
      let normalized;
      if (f === 'name') {
        normalized = normalizeEntryName(payload[f]);
        if (!normalized.ok) return res.status(400).json({ error: normalized.error });
        sets.push(`${col}=?`);
        vals.push(normalized.value);
        continue;
      }
      if (f === 'comment') {
        normalized = normalizeEntryComment(payload[f]);
        if (!normalized.ok) return res.status(400).json({ error: normalized.error });
        sets.push(`${col}=?`);
        vals.push(normalized.value);
        continue;
      }
      if (f === 'sort_index') {
        normalized = normalizeEntrySortIndex(payload[f]);
        if (!normalized.ok) return res.status(400).json({ error: normalized.error });
        sets.push(`${col}=?`);
        vals.push(normalized.value);
        continue;
      }
      normalized = normalizeEntryMonthValue(f, payload[f]);
      if (!normalized.ok) return res.status(400).json({ error: normalized.error });
      sets.push(`${col}=?`);
      vals.push(encryptNumber(normalized.value));
    }
    if (!sets.length && !groupChange) {
      return res.status(400).json({ error: 'Nothing to update' });
    }

    // All validation must finish before any grouping, ordering or field writes.
    const updateEntry = db.transaction(() => {
      if (groupChange) {
        const { entry, newGroupId } = groupChange;
        const maxRow = newGroupId === null
          ? db.prepare('SELECT COALESCE(MAX(sort_index),0) mx FROM entries WHERE owner_id = @ownerId AND year_id=? AND type=? AND group_id IS NULL')
              .get({ ownerId }, entry.yearId, entry.type)
          : db.prepare('SELECT COALESCE(MAX(sort_index),0) mx FROM entries WHERE owner_id = @ownerId AND year_id=? AND type=? AND group_id=?')
              .get({ ownerId }, entry.yearId, entry.type, newGroupId);
        const nextIndex = Number(maxRow?.mx ?? 0) + 1;
        db.prepare('UPDATE entries SET group_id=?, sort_index=? WHERE owner_id = @ownerId AND id=?').run({ ownerId }, newGroupId, nextIndex, entryId);
        normalizeEntrySortIndexes(entry.yearId, entry.type, entry.groupId ?? null);
        normalizeEntrySortIndexes(entry.yearId, entry.type, newGroupId);
      }
      if (!sets.length) return 1;
      const info = db.prepare(`UPDATE entries SET ${sets.join(', ')} WHERE owner_id = @ownerId AND id=?`).run({ ownerId }, ...vals, entryId);
      return info.changes;
    });
    res.json({ ok: true, updated: updateEntry() });
  });
  app.delete('/api/entries', (req,res)=>{
    if (guardKeyMismatch(res)) return;
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length===0) return res.status(400).json({ error: 'No ids' });
    const info = db.prepare(`DELETE FROM entries WHERE owner_id = @ownerId AND id IN (${ids.map(()=>'?').join(',')})`).run({ ownerId }, ...ids);
    res.json({ ok: true, removed: info.changes });
  });
  app.post('/api/entries/reorder', (req,res)=>{
    if (guardKeyMismatch(res)) return;
    const { orderedIds } = req.body;
    if (!Array.isArray(orderedIds)) return res.status(400).json({ error: 'orderedIds required' });
    const stmt = db.prepare('UPDATE entries SET sort_index=? WHERE owner_id = @ownerId AND id=?');
    let i = 1;
    const tx = db.transaction(list => { for (const id of list) stmt.run({ ownerId }, i++, id); });
    tx(orderedIds);
    res.json({ ok: true });
  });

  // Savings
  app.get('/api/savings', (req,res)=>{
    if (guardKeyMismatch(res)) return;
    const goals = db.prepare(
      'SELECT id, name, target_value AS targetValue, sort_index FROM savings_goals WHERE owner_id = @ownerId ORDER BY sort_index, id'
    ).all({ ownerId });
    const items = db.prepare(
      'SELECT id, goal_id AS goalId, name, value, sort_index FROM savings_items WHERE owner_id = @ownerId ORDER BY sort_index, id'
    ).all({ ownerId });
    const grouped = new Map();
    for (const item of items) {
      if (!grouped.has(item.goalId)) grouped.set(item.goalId, []);
      grouped.get(item.goalId).push({
        id: item.id,
        goalId: item.goalId,
        name: item.name ?? '',
        value: item.value,
        sortIndex: item.sort_index ?? item.sortIndex ?? 0,
      });
    }
    const response = goals.map((goal) => ({
      id: goal.id,
      name: goal.name,
      targetValue: goal.targetValue == null ? null : decryptToNumber(goal.targetValue),
      sortIndex: goal.sort_index ?? goal.sortIndex ?? 0,
      items: (grouped.get(goal.id) ?? []).map(item => ({
        ...item,
        value: decryptToNumber(item.value),
      })),
    }));
    res.json({ goals: response });
  });

  app.post('/api/savings', (req,res)=>{
    if (guardKeyMismatch(res)) return;
    const { name, targetValue } = req.body || {};
    const trimmedName = clampText(name, 80);
    if (!trimmedName) return res.status(400).json({ error: 'Goal name required' });
    let target = null;
    if (targetValue !== undefined && targetValue !== null && targetValue !== '') {
      const n = Number(targetValue);
      if (!Number.isFinite(n)) return res.status(400).json({ error: 'Invalid target value' });
      target = encryptNumber(n);
    }
    const info = db.prepare(
      `INSERT INTO savings_goals(owner_id, name, target_value, sort_index)
       SELECT @ownerId, ?, ?, COALESCE(MAX(sort_index), 0) + 1 FROM savings_goals WHERE owner_id = @ownerId`
    ).run({ ownerId }, trimmedName, target);
    res.json({ ok: true, id: info.lastInsertRowid });
  });

  app.patch('/api/savings/:goalId', (req,res)=>{
    if (guardKeyMismatch(res)) return;
    const { goalId } = req.params;
    const payload = req.body || {};
    const sets = [];
    const vals = [];
    if (typeof payload.name === 'string') {
      const trimmed = clampText(payload.name, 80);
      if (!trimmed) return res.status(400).json({ error: 'Goal name required' });
      sets.push('name=?');
      vals.push(trimmed);
    }
    if ('targetValue' in payload) {
      if (payload.targetValue === null || payload.targetValue === '') {
        sets.push('target_value=?');
        vals.push(null);
      } else {
        const num = Number(payload.targetValue);
        if (!Number.isFinite(num)) return res.status(400).json({ error: 'Invalid target value' });
        sets.push('target_value=?');
        vals.push(encryptNumber(num));
      }
    }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
    vals.push(goalId);
    const info = db.prepare(`UPDATE savings_goals SET ${sets.join(', ')} WHERE owner_id = @ownerId AND id=?`).run({ ownerId }, ...vals);
    res.json({ ok: true, updated: info.changes });
  });

  app.delete('/api/savings/:goalId', (req,res)=>{
    if (guardKeyMismatch(res)) return;
    const { goalId } = req.params;
    const info = db.prepare('DELETE FROM savings_goals WHERE owner_id = @ownerId AND id=?').run({ ownerId }, goalId);
    res.json({ ok: true, removed: info.changes });
  });

  app.post('/api/savings/:goalId/items', (req,res)=>{
    if (guardKeyMismatch(res)) return;
    const { goalId } = req.params;
    const goal = db.prepare('SELECT id FROM savings_goals WHERE owner_id = @ownerId AND id=?').get({ ownerId }, goalId);
    if (!goal) return res.status(404).json({ error: 'Goal not found' });
    const { name = '', value = 0 } = req.body || {};
    const trimmedName = clampText(name, 80);
    const numericValue = Number(value);
    if (!Number.isFinite(numericValue)) return res.status(400).json({ error: 'Invalid value' });
    const mx = db.prepare('SELECT COALESCE(MAX(sort_index),0) AS mx FROM savings_items WHERE owner_id = @ownerId AND goal_id=?').get({ ownerId }, goalId)
      .mx;
    const info = db
      .prepare('INSERT INTO savings_items(owner_id, goal_id, name, value, sort_index) VALUES (@ownerId, ?,?,?,?)')
      .run({ ownerId }, goalId, trimmedName || null, encryptNumber(numericValue), Number(mx ?? 0) + 1);
    res.json({ ok: true, id: info.lastInsertRowid });
  });

  app.patch('/api/savings/items/:itemId', (req,res)=>{
    if (guardKeyMismatch(res)) return;
    const { itemId } = req.params;
    const payload = req.body || {};
    const sets = [];
    const vals = [];
    if ('name' in payload) {
      const trimmed = clampText(payload.name, 80);
      sets.push('name=?');
      vals.push(trimmed || null);
    }
    if ('value' in payload) {
      const num = Number(payload.value);
      if (!Number.isFinite(num)) return res.status(400).json({ error: 'Invalid value' });
      sets.push('value=?');
      vals.push(encryptNumber(num));
    }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
    vals.push(itemId);
    const info = db.prepare(`UPDATE savings_items SET ${sets.join(', ')} WHERE owner_id = @ownerId AND id=?`).run({ ownerId }, ...vals);
    res.json({ ok: true, updated: info.changes });
  });

  app.delete('/api/savings/items/:itemId', (req,res)=>{
    if (guardKeyMismatch(res)) return;
    const { itemId } = req.params;
    const info = db.prepare('DELETE FROM savings_items WHERE owner_id = @ownerId AND id=?').run({ ownerId }, itemId);
    res.json({ ok: true, removed: info.changes });
  });

  // Export
  app.post('/api/export', onExport, async (req,res,next)=>{
    if (guardKeyMismatch(res)) return;
    const { years, savings = true, subscriptions = true } = req.body || {};
    if (!Array.isArray(years) || typeof savings !== 'boolean' || typeof subscriptions !== 'boolean') {
      return res.status(400).json({ error: 'Invalid export selection' });
    }
    if (!years.length && !savings && !subscriptions) return res.status(400).json({ error: 'No data selected' });
    if (years.length > MAX_EXPORT_YEARS) return res.status(400).json({ error: `Too many years (maximum ${MAX_EXPORT_YEARS})` });
    if (years.some((year) => !Number.isInteger(year) || year < 1000 || year > 9999)) {
      return res.status(400).json({ error: 'Invalid years' });
    }
    if (workbookJobs.exportInProgress) {
      res.setHeader('Retry-After', '1');
      return res.status(429).json({ error: 'EXPORT_BUSY', message: 'Another export is running. Please retry.' });
    }
    workbookJobs.exportInProgress = true;
    try {
      const wb = await exportYearsToWorkbook(db, ownerId, [...new Set(years)], { savings, subscriptions });
      if (!wb.worksheets.length) return res.status(404).json({ error: 'No selected years found' });
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename="mopay_export.xlsx"');
      await wb.xlsx.write(res);
      res.end();
    } catch (err) {
      if (err?.code === 'EXPORT_LIMIT_EXCEEDED') {
        return res.status(413).json({
          error: err.code,
          message: 'This export selection is too large. Export fewer years or collections at a time, or use a SQLite backup for a full copy.',
        });
      }
      if (!res.headersSent && isSqliteBusyError(err)) return respondSqliteBusy(res);
      return next(err);
    } finally {
      workbookJobs.exportInProgress = false;
    }
  });

  app.get('/api/import/template', async (_req,res,next)=>{
    if (guardKeyMismatch(res)) return;
    try {
      const wb = await exportImportTemplateWorkbook();
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename="mopay_import_template.xlsx"');
      await wb.xlsx.write(res);
      res.end();
    } catch (err) {
      if (!res.headersSent && isSqliteBusyError(err)) return respondSqliteBusy(res);
      return next(err);
    }
  });

  const importCollectionNames = ['savings', 'subscriptions'];
  const countGlobalData = () => ({
    savings: db.prepare('SELECT COUNT(*) AS count FROM savings_goals WHERE owner_id = @ownerId').get({ ownerId }).count,
    subscriptions: db.prepare('SELECT COUNT(*) AS count FROM subscriptions WHERE owner_id = @ownerId').get({ ownerId }).count,
  });
  const importRevision = createImportRevision(db, ownerId);

  const previewImport = db.transaction((parsed, digest) => {
    const existingGlobals = countGlobalData();
    const replacementRevisions = {};
    const years = parsed.years.map(({ year, counts }) => {
      const exists = Boolean(getYearRow(year));
      if (exists) replacementRevisions[year] = importRevision(digest, year);
      return { year, exists, ...counts };
    });
    for (const key of importCollectionNames) {
      if (existingGlobals[key] && parsed.globals[key].length) {
        replacementRevisions[key] = importRevision(digest, key);
      }
    }
    return {
      ok: true,
      years,
      collections: {
        savings: {
          existing: existingGlobals.savings,
          count: parsed.globals.savings.length,
          items: parsed.globals.savings.reduce((total, goal) => total + goal.items.length, 0),
        },
        subscriptions: {
          existing: existingGlobals.subscriptions,
          count: parsed.globals.subscriptions.length,
          limit: MAX_SUBSCRIPTIONS,
        },
      },
      replacementRevisions,
      warnings: parsed.warnings,
    };
  });

  function validReplacementRevisions(revisions) {
    if (!revisions || typeof revisions !== 'object' || Array.isArray(revisions)) return false;
    const entries = Object.entries(revisions);
    return entries.length <= IMPORT_LIMITS.sheets + importCollectionNames.length && entries.every(([key, value]) =>
      (/^(?:0|[1-9]\d{0,3})$/.test(key) || importCollectionNames.includes(key)) &&
      typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
    );
  }

  app.post('/api/import/validate', async (req,res)=>{
    if (guardKeyMismatch(res)) return;
    const { name, data } = req.body || {};
    if (!isImportFileName(name)) {
      return res.status(400).json({ ok: false, error: 'INVALID_NAME', message: 'Select an .xlsx file based on the Mopay import template.' });
    }
    if (!data || typeof data !== 'string') {
      return res.status(400).json({ ok: false, error: 'MISSING_DATA' });
    }

    try {
      const workbook = await loadImportWorkbook(data);
      if (res.destroyed) return;
      if (!canContinue(req)) return res.status(401).json({ error: 'AUTH_REQUIRED' });
      const parsed = parseImportTemplate(workbook);
      if (!parsed.ok) return res.status(400).json(templateErrorBody(parsed));
      res.json(previewImport(parsed, workbookDigest(data)));
    } catch (err) {
      if (respondImportLimit(res, err)) return;
      if (isSqliteBusyError(err)) return respondSqliteBusy(res);
      console.error('Import template validation failed', err);
      res.status(400).json({ ok: false, error: 'INVALID_FILE', message: 'The file could not be read as an XLSX workbook. Save it again as .xlsx and retry.' });
    }
  });

  app.post('/api/import', async (req,res)=>{
    if (guardKeyMismatch(res)) return;
    if (workbookJobs.importInProgress) {
      return res.status(423).json({
        ok: false,
        error: 'IMPORT_IN_PROGRESS',
        message: 'Another import is currently running. Please wait and try again.',
      });
    }
    const { name, data, overwriteYears, importYears, collections, replacementRevisions = {} } = req.body || {};
    if (!isImportFileName(name)) {
      return res.status(400).json({ ok: false, error: 'INVALID_NAME', message: 'Select an .xlsx file based on the Mopay import template.' });
    }
    if (!data || typeof data !== 'string') {
      return res.status(400).json({ ok: false, error: 'MISSING_DATA' });
    }
    if (collections !== undefined && (!collections || typeof collections !== 'object' ||
        Array.isArray(collections) || Object.entries(collections).some(([key, mode]) =>
          !importCollectionNames.includes(key) || !['skip', 'add', 'append', 'replace'].includes(mode)))) {
      return res.status(400).json({ ok: false, error: 'INVALID_COLLECTION_SELECTION', message: 'Choose a valid import action.' });
    }
    if (!validReplacementRevisions(replacementRevisions)) {
      return res.status(400).json({ ok: false, error: 'INVALID_REPLACEMENT_REVISIONS', message: 'Check the workbook again before replacing data.' });
    }
    const overwriteSet = new Set(
      Array.isArray(overwriteYears)
        ? overwriteYears.map((year) => Number(year)).filter((year) => Number.isInteger(year))
        : []
    );
    const importYearSet = new Set(
      Array.isArray(importYears)
        ? importYears.map((year) => Number(year)).filter((year) => Number.isInteger(year))
        : []
    );

    try {
      workbookJobs.importInProgress = true;
      const workbook = await loadImportWorkbook(data);
      if (res.destroyed) return;
      if (!canContinue(req)) return res.status(401).json({ error: 'AUTH_REQUIRED' });
      const parsed = parseImportTemplate(workbook);
      if (!parsed.ok) return res.status(400).json(templateErrorBody(parsed));
      const allSheets = parsed.years;
      const workbookYears = allSheets.map(({ year }) => year);
      const explicitYears = importYearSet.size > 0 || collections !== undefined;
      const sheets = explicitYears ? allSheets.filter(({ year }) => importYearSet.has(year)) : allSheets;

      const importTx = db.transaction(() => {
        const existing = workbookYears.length
          ? db.prepare(`SELECT year FROM years WHERE owner_id = @ownerId AND year IN (${workbookYears.map(() => '?').join(',')})`).all({ ownerId }, ...workbookYears)
          : [];
        const existingSet = new Set(existing.map(({ year }) => year));
        const missingOverwrite = explicitYears
          ? sheets.filter(({ year }) => existingSet.has(year) && !overwriteSet.has(year)).map(({ year }) => year)
          : [];
        if (missingOverwrite.length) return { error: 'OVERWRITE_REQUIRED', years: missingOverwrite };

        const counts = countGlobalData();
        const modes = Object.fromEntries(importCollectionNames.map(key => [
          key, collections?.[key] ?? (collections === undefined && !counts[key] ? 'add' : 'skip'),
        ]));
        const replacements = [
          ...sheets.map(({ year }) => year).filter(year => overwriteSet.has(year)),
          ...importCollectionNames.filter(key => modes[key] === 'replace' && parsed.globals[key].length),
        ];
        if (replacements.length) {
          const digest = workbookDigest(data);
          if (replacements.some(key => !replacementRevisions[key] ||
              replacementRevisions[key] !== importRevision(digest, key))) {
            return {
              error: 'IMPORT_PREVIEW_STALE',
              message: 'The import preview is out of date. Review the current data and confirm replacement again.',
            };
          }
        }
        // Older clients use add only for an empty collection. Append is an explicit choice.
        const conflicts = importCollectionNames.filter(key =>
          modes[key] === 'add' && counts[key] && parsed.globals[key].length
        );
        if (conflicts.length) {
          return {
            error: 'COLLECTION_OVERWRITE_REQUIRED',
            existing: Object.fromEntries(conflicts.map(key => [key, counts[key]])),
            message: 'The database now has data in a selected collection. Review the import and confirm replacement if needed.',
          };
        }

        const incomingSubscriptions = parsed.globals.subscriptions.length;
        if (modes.subscriptions === 'append' && counts.subscriptions + incomingSubscriptions > MAX_SUBSCRIPTIONS && incomingSubscriptions > 0) {
          return {
            error: 'SUBSCRIPTION_LIMIT',
            existing: counts.subscriptions,
            limit: MAX_SUBSCRIPTIONS,
            message: `Adding ${incomingSubscriptions} subscriptions would exceed the limit of ${MAX_SUBSCRIPTIONS}, including archived subscriptions.`,
          };
        }

        const results = {
          imported: [],
          skipped: explicitYears ? workbookYears.filter(year => existingSet.has(year) && !importYearSet.has(year)) : [],
          overwritten: [],
          collections: {},
        };

        for (const { year, incomes, expenses, exported } of sheets) {
          const exists = existingSet.has(year);
          const shouldOverwrite = overwriteSet.has(year);
          if (exists && !shouldOverwrite) {
            results.skipped.push(year);
            continue;
          }

          let yearRow = getYearRow(year);
          if (exists && yearRow && shouldOverwrite) {
            clearYearData(yearRow.id);
            results.overwritten.push(year);
          }
          if (!yearRow) {
            db.prepare('INSERT INTO years(owner_id, year) VALUES (@ownerId, ?)').run({ ownerId }, year);
            yearRow = getYearRow(year);
          }
          if (!yearRow) throw new Error('YEAR_CREATE_FAILED');

          const monthPlaceholders = MONTH_COLUMNS.map(() => '?').join(', ');
          const insertEntry = db.prepare(
            `INSERT INTO entries(owner_id, type,name,year_id,group_id,comment,${MONTH_COLUMNS_SQL},sort_index)
             VALUES (@ownerId, ?,?,?,?, ?, ${monthPlaceholders}, ?)`
          );
          const insertTag = db.prepare(
            `INSERT INTO entry_tags(owner_id, entry_id, month, color, text, created_at, updated_at)
             VALUES (@ownerId, @entryId, @month, @color, @text, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
             ON CONFLICT(entry_id, month)
             DO UPDATE SET color=excluded.color, text=excluded.text, updated_at=CURRENT_TIMESTAMP`
          );
          const insertGroup = db.prepare(
            'INSERT INTO entry_groups(owner_id, type,name,year_id,sort_index) VALUES (@ownerId, ?,?,?,?)'
          );

          const importEntriesForType = (items, entryType) => {
            const groupIdByName = new Map();
            let groupSort = 0;
            const entrySortByGroup = new Map(); // key: groupId (number) or null
            let currentGroupId = null;

            const ensureGroupId = (groupName) => {
              // The template parser already maps "Ungrouped" and empty names to null.
              const normalized = clampText(groupName ?? '', 40);
              if (!normalized) return null;
              if (!exported && groupIdByName.has(normalized)) return groupIdByName.get(normalized);
              groupSort += 1;
              const info = insertGroup.run({ ownerId }, entryType, normalized, yearRow.id, groupSort);
              const id = info.lastInsertRowid;
              groupIdByName.set(normalized, id);
              return id;
            };

            for (const item of items) {
              if (item.kind === 'group') {
                currentGroupId = ensureGroupId(item.name);
                continue;
              }
              if (item.kind !== 'entry') continue;
              const months = item.months.map((value) => encryptNumber(value));
              const sortKey = currentGroupId ?? null;
              const nextSort = (entrySortByGroup.get(sortKey) ?? 0) + 1;
              entrySortByGroup.set(sortKey, nextSort);
              const info = insertEntry.run({ ownerId },
                entryType,
                item.name,
                yearRow.id,
                currentGroupId,
                item.comment || null,
                ...months,
                nextSort
              );
              const entryId = info.lastInsertRowid;
              if (item.tags) {
                for (const [month, tag] of Object.entries(item.tags)) {
                  const color = TAG_COLORS.has(tag.color) ? tag.color : 'none';
                  const tagText = clampText(tag.text ?? '', 200);
                  if (color === 'none' && !tagText) continue;
                  insertTag.run({ ownerId, entryId, month, color, text: tagText });
                }
              }
            }
          };

          importEntriesForType(incomes, 'income');
          importEntriesForType(expenses, 'expense');

          results.imported.push(year);
        }

        if (modes.savings !== 'skip' && parsed.globals.savings.length) {
          if (modes.savings === 'replace') db.prepare('DELETE FROM savings_goals WHERE owner_id = @ownerId').run({ ownerId });
          const firstGoalIndex = modes.savings === 'append' && counts.savings > 0
            ? db.prepare('SELECT COALESCE(MAX(sort_index), 0) + 1 AS next FROM savings_goals WHERE owner_id = @ownerId').get({ ownerId }).next
            : 0;
          const insertGoal = db.prepare('INSERT INTO savings_goals(owner_id, name, target_value, sort_index) VALUES (@ownerId, ?,?,?)');
          const insertItem = db.prepare('INSERT INTO savings_items(owner_id, goal_id, name, value, sort_index) VALUES (@ownerId, ?,?,?,?)');
          parsed.globals.savings.forEach((goal, goalIndex) => {
            const goalId = insertGoal.run({ ownerId }, goal.name, encryptNumber(goal.targetValue), firstGoalIndex + goalIndex).lastInsertRowid;
            goal.items.forEach((item, itemIndex) => {
              insertItem.run({ ownerId }, goalId, item.name || null, encryptNumber(item.value), itemIndex);
            });
          });
          results.collections.savings = parsed.globals.savings.length;
        }

        if (modes.subscriptions !== 'skip' && parsed.globals.subscriptions.length) {
          if (modes.subscriptions === 'replace') db.prepare('DELETE FROM subscriptions WHERE owner_id = @ownerId').run({ ownerId });
          const insertSubscription = prepareSubscriptionInsert(db, ownerId);
          parsed.globals.subscriptions.forEach(insertSubscription);
          results.collections.subscriptions = parsed.globals.subscriptions.length;
        }

        return results;
      });

      const results = importTx.immediate();
      if (results.error) {
        return res.status(results.error === 'OVERWRITE_REQUIRED' ? 400 : 409).json({ ok: false, ...results });
      }
      res.json({ ok: true, ...results });
    } catch (err) {
      if (respondImportLimit(res, err)) return;
      if (isSqliteBusyError(err)) return respondSqliteBusy(res);
      console.error('Import failed', err);
      res.status(400).json({ ok: false, error: 'IMPORT_FAILED' });
    } finally {
      workbookJobs.importInProgress = false;
    }
  });

  // Encryption status for migration notice
  app.get('/api/encryption/status', (_req,res)=>{
    const migrated = db.prepare("SELECT value FROM meta WHERE key='enc_migrated'").get();
    const notice = db.prepare("SELECT value FROM meta WHERE key='enc_notice_pending'").get();
    res.json({
      encryptionEnabled: true,
      migrationRan: migrated?.value === '1',
      showNotice: ownerId === 'legacy' && notice?.value === '1',
      keyMismatch,
    });
  });

  app.post('/api/encryption/notice-ack', (_req,res)=>{
    if (ownerId === 'legacy') db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('enc_notice_pending','0')").run();
    res.json({ ok: true });
  });

  return app;
}
