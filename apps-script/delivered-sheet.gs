/**
 * RTV — "RTV Delivered" Google Sheet.
 *
 * The RTV app POSTs delivered invoices here (one row per invoice + reverse
 * AWB + SKU). Append only: a row whose key is already in the sheet is
 * skipped, never rewritten. The app sends each delivery as it happens and
 * everything again every few hours, so a missed send repairs itself.
 *
 * Setup (once):
 *   1. Create a new Google Sheet, then Extensions > Apps Script, and paste
 *      this file in place of the sample code.
 *   2. Project Settings > Script properties:
 *        SHEET_SECRET = the same value as DELIVERED_SHEET_SECRET in the app
 *   3. Run `authorize` once and allow access.
 *   4. Deploy > New deployment > Web app — Execute as: Me, Who has access:
 *      Anyone. Put the web app URL in the app as DELIVERED_SHEET_URL.
 *      ("Anyone" lets the app's server reach it; the secret keeps others out.)
 *
 * Cells that already have a value are never changed. Blank ones are filled in
 * two cases: Brand (added later), and a row that was added without a SKU
 * because its AWB wasn't in the daily data yet. When the SKU turns up, that
 * row is completed instead of the item being added a second time.
 *
 * Don't rename the tab or reorder the columns. Sorting/filtering is fine, and
 * extra columns to the right of "POD Link" are left alone.
 */

var TAB_NAME = 'RTV Delivered';
var DATE_COLUMNS = ['Return Creation Date', 'Return Delivered Date'];
var KEY_COLUMNS = ['RTV Invoice No', 'Reverse AWB no', 'Variant SKU'];
// Columns added after rows already existed: a blank cell in an existing row
// is filled in; a cell that already has a value is never changed.
var FILL_BLANK_COLUMNS = ['Brand'];
// Kept as text so Sheets doesn't turn IDs into numbers or dates.
var TEXT_COLUMNS = ['Marketplace Order ID', 'Reverse AWB no', 'Variant SKU'];

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    var body = JSON.parse(e.postData.contents);
    var secret = PropertiesService.getScriptProperties().getProperty('SHEET_SECRET');
    if (!secret || body.secret !== secret) {
      return json_({ ok: false, error: 'Not allowed' });
    }
    lock.waitLock(60000);
    var result = appendNew_(body.columns, body.rows || []);
    return json_({ ok: true, added: result.added, skipped: result.skipped, filled: result.filled });
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  } finally {
    lock.releaseLock();
  }
}

function appendNew_(columns, rows) {
  var sheet = tab_(columns);
  var width = columns.length;
  var keyIdx = KEY_COLUMNS.map(function (c) { return columns.indexOf(c); });
  var dateIdx = DATE_COLUMNS.map(function (c) { return columns.indexOf(c); });

  // Append only: rows already in the sheet are never rewritten, so manual
  // edits there stay. Existing keys are just skipped.
  var lastRow = sheet.getLastRow();
  var data = lastRow > 1 ? sheet.getRange(2, 1, lastRow - 1, width).getValues() : [];
  var seen = {};
  data.forEach(function (r, i) { seen[key_(r, keyIdx)] = i; });
  var fillIdx = FILL_BLANK_COLUMNS.map(function (c) { return columns.indexOf(c); })
    .filter(function (i) { return i >= 0; });
  var filled = fillIdx.map(function () { return 0; });

  var skuIdx = columns.indexOf('Variant SKU');
  var textIdx = TEXT_COLUMNS.map(function (c) { return columns.indexOf(c); });
  var sentKeys = {};
  rows.forEach(function (row) { sentKeys[key_(row, keyIdx)] = true; });
  var completed = 0;

  var fresh = [];
  rows.forEach(function (row) {
    row = row.slice(0, width);
    var k = key_(row, keyIdx);
    if (seen.hasOwnProperty(k)) {
      var old = data[seen[k]];
      if (old) {
        fillIdx.forEach(function (c, j) {
          if (old[c] === '' && row[c] !== '' && row[c] != null) { old[c] = row[c]; filled[j]++; }
        });
      }
      return;
    }
    dateIdx.forEach(function (i) { row[i] = toDate_(row[i]); });

    // Same invoice + AWB already here with a blank SKU, and the app no longer
    // sends that blank row: it's this item, now known. Complete that row.
    var blank = row.slice();
    blank[skuIdx] = '';
    var blankKey = key_(blank, keyIdx);
    if (row[skuIdx] !== '' && typeof seen[blankKey] === 'number' && !sentKeys[blankKey]) {
      var at = seen[blankKey];
      delete seen[blankKey];
      seen[k] = at;
      row.forEach(function (v, i) {
        if (data[at][i] !== '' || v === '' || v == null) return;
        var cell = sheet.getRange(at + 2, i + 1);
        if (textIdx.indexOf(i) >= 0) cell.setNumberFormat('@');
        if (dateIdx.indexOf(i) >= 0) cell.setNumberFormat('dd-mm-yyyy');
        cell.setValue(v);
        data[at][i] = v;
        completed++;
      });
      return;
    }

    seen[k] = null;
    fresh.push(row);
  });

  fillIdx.forEach(function (c, j) {
    if (filled[j]) {
      sheet.getRange(2, c + 1, data.length, 1).setValues(data.map(function (r) { return [r[c]]; }));
    }
  });

  if (fresh.length) {
    var start = lastRow + 1;
    textIdx.forEach(function (i) {
      sheet.getRange(start, i + 1, fresh.length, 1).setNumberFormat('@');
    });
    sheet.getRange(start, 1, fresh.length, width).setValues(fresh);
    dateIdx.forEach(function (i) {
      sheet.getRange(start, i + 1, fresh.length, 1).setNumberFormat('dd-mm-yyyy');
    });
  }
  var filledTotal = filled.reduce(function (a, b) { return a + b; }, completed);
  return { added: fresh.length, skipped: rows.length - fresh.length, filled: filledTotal };
}

function tab_(columns) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(TAB_NAME);
  if (!sheet) {
    sheet = ss.getSheets().length === 1 && ss.getSheets()[0].getLastRow() === 0
      ? ss.getSheets()[0].setName(TAB_NAME)
      : ss.insertSheet(TAB_NAME);
  }
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, columns.length).setValues([columns]).setFontWeight('bold');
    sheet.setFrozenRows(1);
    TEXT_COLUMNS.forEach(function (c) {
      sheet.getRange(2, columns.indexOf(c) + 1, sheet.getMaxRows() - 1, 1).setNumberFormat('@');
    });
  } else {
    // A column added to the app later (e.g. Brand) gets its header here.
    var header = sheet.getRange(1, 1, 1, columns.length).getValues()[0];
    columns.forEach(function (c, i) {
      if (header[i] === '') sheet.getRange(1, i + 1).setValue(c).setFontWeight('bold');
    });
  }
  return sheet;
}

function key_(row, keyIdx) {
  return keyIdx.map(function (i) { return String(row[i]); }).join('|');
}

// 'yyyy-mm-dd' -> a real date (so the column sorts/filters as dates).
function toDate_(v) {
  if (v instanceof Date || !v) return v;
  var m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : v;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// Run once from the editor to grant access before deploying.
function authorize() {
  SpreadsheetApp.getActiveSpreadsheet().getName();
}
