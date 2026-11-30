import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { Records, sheetsStore } from '../dist/node/server/records.js';

const token = 'test-token-which-is-at-least-32-characters';
const url = 'https://script.google.com/macros/s/example/exec';
const script = readFileSync(new URL('../integrations/google-sheets/Code.gs', import.meta.url), 'utf8');

function mockSheets() {
  let locked = false;
  let created = false;
  const rows = [];
  const sheet = {
    getLastRow: () => rows.length,
    getRange: row => ({ getValues: () => [rows[row - 1]] }),
    appendRow: row => {
      assert.equal(locked, true);
      rows.push(Array.from(row));
    }
  };
  const env = createContext({
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: key => ({ RECORDS_SHEET_TOKEN: token, RECORDS_SPREADSHEET_ID: 'private-sheet' })[key]
      })
    },
    ContentService: {
      MimeType: { JSON: 'json' },
      createTextOutput: text => ({ setMimeType: () => text })
    },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => {
          assert.equal(locked, false);
          locked = true;
          return true;
        },
        releaseLock: () => { locked = false; }
      })
    },
    SpreadsheetApp: {
      openById: id => {
        assert.equal(id, 'private-sheet');
        return {
          getSheetByName: () => created ? sheet : null,
          insertSheet: name => {
            assert.equal(name, 'Records');
            created = true;
            return sheet;
          }
        };
      },
      flush: () => assert.equal(locked, true)
    }
  });
  runInContext(script, env);
  const request = body => env.doPost({ postData: { contents: body } });
  const store = sheetsStore(url, token, async (address, options) => {
    assert.equal(address, url);
    assert.equal(options.method, 'POST');
    assert.equal(JSON.parse(options.body).token, token);
    return new Response(request(options.body));
  });
  return { store, rows, request };
}

test('Google Apps Script сохраняет только новые рекорды и отдаёт их после перезапуска', async () => {
  const { store, rows, request } = mockSheets();
  assert.deepEqual(JSON.parse(request('{"token":"wrong","record":null}')), { ok: false });
  assert.equal(await store(null), null);

  const first = new Records(store, () => {});
  first.offer(100, ['Ася', '=1+1']);
  await first.refresh();
  assert.equal(rows.length, 2);
  assert.equal(rows[1][1], '["Ася","=1+1"]');

  const next = new Records(store, () => {});
  await next.refresh();
  assert.deepEqual(next.current, first.current);
  next.offer(100, ['Лев']);
  assert.equal(rows.length, 2);
  assert.deepEqual(next.current.players, ['Ася', '=1+1']);

  next.offer(200, ['Лев']);
  await next.refresh();
  assert.equal(rows.length, 3);
  assert.equal(rows[2][0], 200);
  assert.deepEqual(await store(first.current), next.current);
  assert.equal(rows.length, 3);
});

test('пока запись выполняется, сервер сохраняет самый свежий рекорд из очереди', async () => {
  let unlock;
  const gate = new Promise(resolve => { unlock = resolve; });
  const saved = [];
  const records = new Records(async candidate => {
    if (!saved.length) await gate;
    saved.push(candidate.score);
    return candidate;
  }, () => {});

  records.offer(100, ['Ася']);
  const firstSync = records.refresh();
  records.offer(200, ['Лев']);
  records.offer(300, ['Мира']);
  unlock();
  await firstSync;
  await records.refresh();
  assert.deepEqual(saved, [100, 300]);
  assert.equal(records.current.score, 300);
  assert.deepEqual(records.current.players, ['Мира']);
});
