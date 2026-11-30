function recordResponse(ok, record) {
  const body = ok ? { ok: true, record } : { ok: false };
  return ContentService.createTextOutput(JSON.stringify(body))
    .setMimeType(ContentService.MimeType.JSON);
}

function validRecord(record) {
  return record && Number.isSafeInteger(record.score) && record.score > 0
    && Array.isArray(record.players) && record.players.length > 0
    && record.players.every(name => typeof name === 'string' && name.trim().length > 0 && name.length <= 24)
    && typeof record.achievedAt === 'string' && Number.isFinite(Date.parse(record.achievedAt));
}

function doPost(event) {
  const properties = PropertiesService.getScriptProperties();
  const token = properties.getProperty('RECORDS_SHEET_TOKEN');
  const spreadsheetId = properties.getProperty('RECORDS_SPREADSHEET_ID');
  let request;
  try {
    request = JSON.parse(event.postData.contents);
  } catch (error) {
    return recordResponse(false);
  }
  if (!token || !spreadsheetId || !request || request.token !== token
    || (request.record !== null && !validRecord(request.record))) {
    return recordResponse(false);
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return recordResponse(false);
  try {
    const spreadsheet = SpreadsheetApp.openById(spreadsheetId);
    let sheet = spreadsheet.getSheetByName('Records');
    const lastRow = sheet ? sheet.getLastRow() : 0;
    let best = null;
    if (lastRow > 1) {
      const [score, names, date] = sheet.getRange(lastRow, 1, 1, 3).getValues()[0];
      best = {
        score,
        players: JSON.parse(names),
        achievedAt: date instanceof Date ? date.toISOString() : date
      };
      if (!validRecord(best)) return recordResponse(false);
    }

    const proposed = request.record;
    if (proposed && proposed.score > (best ? best.score : 0)) {
      if (!sheet) sheet = spreadsheet.insertSheet('Records');
      if (lastRow === 0) sheet.appendRow(['Score', 'Players (JSON)', 'Achieved at (UTC)']);
      sheet.appendRow([proposed.score, JSON.stringify(proposed.players), proposed.achievedAt]);
      SpreadsheetApp.flush();
      best = proposed;
    }
    return recordResponse(true, best);
  } catch (error) {
    return recordResponse(false);
  } finally {
    lock.releaseLock();
  }
}
