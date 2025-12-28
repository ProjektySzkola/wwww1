const SPREADSHEET_ID = '12oSSKhhbpV85d_rRQ1hUZU5KTRLPOT0SqxC1sdcNXAM';

function doGet(e) {
  return handleRequest(e, 'get');
}

function doPost(e) {
  return handleRequest(e, 'post');
}

/**
 * Wrapper obsługujący Requesty z blokadą (LockService)
 * Zapobiega jednoczesnemu zapisowi przez wiele osób
 */
function handleRequest(e, method) {
  const lock = LockService.getScriptLock();
  // Czekaj max 30 sekund na dostęp do arkusza
  if (!lock.tryLock(30000)) {
    return createJSONOutput({ 
      success: false, 
      error: 'Serwer jest obciążony. Spróbuj ponownie za 10 sekund.' 
    });
  }

  try {
    let result;
    let params;

    if (method === 'get') {
      params = e.parameter;
      // Bezpieczne parsowanie values
      if (params.values) {
        try { params.values = JSON.parse(params.values); } catch(e) {}
      }
    } else {
      // POST
      try {
        params = JSON.parse(e.postData.contents);
      } catch (err) {
        return createJSONOutput({ success: false, error: 'Invalid JSON body' });
      }
    }

    const action = params.action;

    // Routing akcji
    switch (action) {
      case 'updateScore':
        result = updateScore(params);
        break;
      case 'addEvent':
        result = addEvent(params);
        break;
      case 'clearMatchAssignment':
        result = clearMatchAssignment(params);
        break;
      case 'updateRange': 
        result = handleUpdateRangeCore(params.spreadsheetId || SPREADSHEET_ID, params.range, params.values); 
        break;
      case 'updateCell': 
        result = handleUpdateCellCore(params.spreadsheetId || SPREADSHEET_ID, params.range, params.value); 
        break;
      case 'updateMatchAssignment': 
        result = updateMatchAssignment(params); 
        break;
      case 'appendRow':
        result = handleAppendRowCore(params.spreadsheetId || SPREADSHEET_ID, params.sheetName, params.values);
        break;
      case 'updateRow':
        result = handleUpdateRowCore(params.spreadsheetId || SPREADSHEET_ID, params.sheetName, params.rowIndex, params.values);
        break;
      case 'clearRange':
        result = handleClearRangeCore(params.spreadsheetId || SPREADSHEET_ID, params.range);
        break;
      default: 
        result = { success: false, error: 'Nieznana akcja: ' + action };
    }

    // Obsługa JSONP dla GET
    if (method === 'get' && params.callback) {
      const output = params.callback + '(' + JSON.stringify(result) + ')';
      return ContentService.createTextOutput(output).setMimeType(ContentService.MimeType.JAVASCRIPT);
    }
    
    return createJSONOutput(result);

  } catch (err) {
    return createJSONOutput({ success: false, error: err.toString() });
  } finally {
    // BARDZO WAŻNE: Zwolnij blokadę, żeby inni mogli edytować
    lock.releaseLock();
  }
}

function createJSONOutput(data) {
  return ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);
}

// --- CORE FUNCTIONS (Zabezpieczone) ---

function getSheetAndHeaders(spreadsheet, sport, type) {
    const sheetMap = {
        'basketball': { matches: 'matches_basketball', log: 'log_basketball' },
        'football': { matches: 'matches_football', log: 'log_football' },
        'volleyball': { matches: 'matches_volleyball', log: 'log_volleyball' }
    };

    const sheetName = sheetMap[sport] ? sheetMap[sport][type] : null;
    if (!sheetName) return { error: 'Nieznany sport: ' + sport };

    const sheet = spreadsheet.getSheetByName(sheetName);
    if (!sheet) return { error: 'Arkusz ' + sheetName + ' nie istnieje.' };
    
    const data = sheet.getDataRange().getValues();
    if (data.length === 0) return { sheet, headers: [], data, error: 'Pusty arkusz' };

    const headers = data[0].map(h => String(h).toLowerCase().trim());
    return { sheet, headers, data };
}


function updateScore(params) {
    const { matchId, sport, score } = params;
    const spreadsheet = SpreadsheetApp.openById(SPREADSHEET_ID);

    const { sheet, headers, data, error } = getSheetAndHeaders(spreadsheet, sport, 'matches');
    if (error && !sheet) return { success: false, error };

    const scoreColumns = {
        'football': { a: 'score_a', b: 'score_b' },
        'basketball': { a: 'points_a', b: 'points_b' },
        'volleyball': { a: 'sets_a', b: 'sets_b' }
    };

    if (!scoreColumns[sport]) {
        return { success: false, error: 'Nieznana konfiguracja wyników dla sportu: ' + sport };
    }

    const colNames = scoreColumns[sport];
    const colIdx = {
        id: headers.indexOf('match_id'),
        score_a: headers.indexOf(colNames.a),
        score_b: headers.indexOf(colNames.b)
    };

    if (colIdx.id === -1) return { success: false, error: 'Brak kolumny match_id' };
    if (colIdx.score_a === -1 || colIdx.score_b === -1) return { success: false, error: 'Brak kolumn wyników (' + colNames.a + '/' + colNames.b + ')' };

    let rowIndex = -1;
    for (let i = 1; i < data.length; i++) {
        if (String(data[i][colIdx.id]) === String(matchId)) {
            rowIndex = i + 1;
            break;
        }
    }

    if (rowIndex === -1) return { success: false, error: 'Nie znaleziono meczu o ID: ' + matchId };

    sheet.getRange(rowIndex, colIdx.score_a + 1).setValue(score.a);
    sheet.getRange(rowIndex, colIdx.score_b + 1).setValue(score.b);

    SpreadsheetApp.flush();
    return { success: true, message: 'Wynik dla meczu ' + matchId + ' zaktualizowany.' };
}

function addEvent(params) {
    const { sport, eventData } = params; // eventData to obiekt np. { match_id: '...', player_id: '...', event_type: 'goal', ... }
    const spreadsheet = SpreadsheetApp.openById(SPREADSHEET_ID);

    const { sheet, headers, error } = getSheetAndHeaders(spreadsheet, sport, 'log');
    if (error && !sheet) return { success: false, error };

    if (headers.length === 0) return { success: false, error: "Brak nagłówków w arkuszu loga" };

    // Upewnij się, że event_id i timestamp są dodane
    const newEventData = {
        event_id: Utilities.getUuid(),
        timestamp: new Date(),
        ...eventData
    };

    // Stwórz wiersz w odpowiedniej kolejności
    const newRow = headers.map(header => newEventData[header] || '');

    sheet.appendRow(newRow);
    SpreadsheetApp.flush();

    return { success: true, message: 'Zdarzenie dodane do loga.' };
}

function clearMatchAssignment(params) {
  const { matchId, sport } = params;
  const spreadsheet = SpreadsheetApp.openById(SPREADSHEET_ID);

  const { sheet, headers, data, error } = getSheetAndHeaders(spreadsheet, sport, 'matches');
  if (error && !sheet) return { success: false, error };

  // Dynamic column search
  const colIdx = {
    id: headers.findIndex(h => h === 'match_id' || h === 'id'),
    date: headers.findIndex(h => h.includes('date') || h === 'data'),
    time: headers.findIndex(h => h.includes('time') || h === 'czas'),
    place: headers.findIndex(h => h.includes('place') || h === 'miejsce' || h === 'boisko')
  };

  if (colIdx.id === -1) return { success: false, error: 'Brak kolumny ID w arkuszu ' + sheet.getName() };

  // Find row index
  let rowIndex = -1;
  for (let i = 1; i < data.length; i++) {
    if (String(data[i][colIdx.id]) === String(matchId)) {
      rowIndex = i + 1;
      break;
    }
  }

  if (rowIndex === -1) return { success: false, error: 'Nie znaleziono meczu o ID: ' + matchId };

  // Clear the cells for date, time, and pitch
  if (colIdx.date !== -1) sheet.getRange(rowIndex, colIdx.date + 1).clearContent();
  if (colIdx.time !== -1) sheet.getRange(rowIndex, colIdx.time + 1).clearContent();
  if (colIdx.place !== -1) sheet.getRange(rowIndex, colIdx.place + 1).clearContent();

  SpreadsheetApp.flush();
  return { success: true, message: 'Wyczyszczono przypisanie dla meczu ' + matchId };
}


function updateMatchAssignment(params) {
  // Ta funkcja jest teraz bezpieczna dzięki LockService w handleRequest
  const { matchId, sport, date, time, pitch } = params;
  const spreadsheet = SpreadsheetApp.openById(SPREADSHEET_ID);
  
  const sheetMap = {
    'basketball': 'matches_basketball',
    'football': 'matches_football',
    'volleyball': 'matches_volleyball'
  };
  const sheetName = sheetMap[sport] || ('matches_' + sport);
  const sheet = spreadsheet.getSheetByName(sheetName);
  
  if (!sheet) return { success: false, error: 'Arkusz ' + sheetName + ' nie istnieje.' };
  
  const data = sheet.getDataRange().getValues();
  if (data.length === 0) return { success: false, error: 'Pusty arkusz' };

  const headers = data[0].map(h => String(h).toLowerCase().trim());
  
  // Dynamiczne szukanie kolumn - wymuszone szukanie "place"
  const colIdx = {
    id: headers.findIndex(h => h === 'match_id' || h === 'id'),
    date: headers.findIndex(h => h === 'date' || h === 'data'),
    time: headers.findIndex(h => h === 'time' || h === 'czas'),
    place: headers.findIndex(h => h === 'place')
  };
  
  if (colIdx.id === -1) return { success: false, error: 'Brak kolumny ID w arkuszu ' + sheetName + '. Nagłówki: ' + headers.join(', ') };
  if (colIdx.place === -1) return { success: false, error: 'Brak kolumny "place" w arkuszu ' + sheetName + '. Nagłówki: ' + headers.join(', ') };
  
  let rowIndex = -1;
  for (let i = 1; i < data.length; i++) {
    if (String(data[i][colIdx.id]) === String(matchId)) {
      rowIndex = i + 1;
      break;
    }
  }

  if (rowIndex === -1) return { success: false, error: 'Nie znaleziono ID: ' + matchId + ' w arkuszu ' + sheetName };

  // PRECYZYJNY ZAPIS - tylko zmieniane komórki
  if (colIdx.date !== -1 && date) sheet.getRange(rowIndex, colIdx.date + 1).setValue(date);
  if (colIdx.time !== -1 && time) sheet.getRange(rowIndex, colIdx.time + 1).setValue(time);
  
  if (colIdx.place !== -1 && pitch !== undefined && pitch !== null && pitch !== '') {
    // Jeśli pitch to "Boisko 1", wyciągamy sam numer lub zapisujemy jak jest
    let finalPitch = pitch;
    if (typeof pitch === 'string' && pitch.toLowerCase().includes('boisko')) {
       const match = pitch.match(/\d+/);
       if (match) finalPitch = match[0];
    }
    sheet.getRange(rowIndex, colIdx.place + 1).setValue(finalPitch);
  }
  
  SpreadsheetApp.flush(); 
  return { success: true, message: 'Zaktualizowano mecz ' + matchId + ' w arkuszu ' + sheetName };
}

function handleUpdateRangeCore(spreadsheetId, range, values) {
  // Zostawiamy jak jest, ale dzięki LockService nikt nie wtrąci się między clear a set
  const ss = SpreadsheetApp.openById(spreadsheetId);
  const sheet = ss.getSheetByName(range.split('!')[0]);
  const rangeObj = sheet.getRange(range);
  
  // UWAGA: To nadal ryzykowne przy pełnym przeładowaniu danych (Bulk Update), 
  // ale LockService zapobiegnie crashom.
  rangeObj.clearContent();
  if (values && values.length) {
    sheet.getRange(rangeObj.getRow(), rangeObj.getColumn(), values.length, values[0].length).setValues(values);
  }
  return { success: true };
}

// Pozostałe funkcje core (handleUpdateCellCore, etc.) mogą zostać bez zmian,
// ponieważ są wywoływane wewnątrz bloku LockService.
function handleUpdateCellCore(sid, range, val) {
    const ss = SpreadsheetApp.openById(sid);
    const parts = range.split('!');
    ss.getSheetByName(parts[0]).getRange(parts[1]).setValue(val);
    return { success: true };
}
function handleAppendRowCore(sid, sName, vals) {
    const s = SpreadsheetApp.openById(sid).getSheetByName(sName);
    s.getRange(s.getLastRow()+1, 1, vals.length, vals[0].length).setValues(vals);
    return { success: true };
}
function handleUpdateRowCore(sid, sName, rIdx, vals) {
    const s = SpreadsheetApp.openById(sid).getSheetByName(sName);
    const v = Array.isArray(vals[0]) ? vals : [vals];
    s.getRange(rIdx, 1, 1, v[0].length).setValues(v);
    return { success: true };
}
function handleClearRangeCore(sid, range) {
    const ss = SpreadsheetApp.openById(sid);
    ss.getSheetByName(range.split('!')[0]).getRange(range).clearContent();
    return { success: true };
}