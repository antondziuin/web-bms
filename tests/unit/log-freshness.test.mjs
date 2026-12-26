import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyUpdate, createState } from '../../js/model.js';
import { makeLiveRecord, recordPoint, parseLogFile, toCsv, toJson } from '../../js/logformat.js';

function battery(kind = 'JBD'){
  return { id: 'fixture', device: { name: 'Fixture' }, driver: { kind }, state: createState(), logCellsTs: 0 };
}
function update(bat, p, now){
  const res = applyUpdate(bat.state, p, now);
  if (res.cells) bat.logCellsTs = now;
  return res.summary ? makeLiveRecord(bat, now) : null;
}
const summary = { totalV: 6.6, current: -2, soc: 80 };

test('JBD records pack summaries without inventing cell values before the first cell packet', () => {
  const bat = battery();
  const r = update(bat, summary, 1000);
  assert.equal(r.v, 6.6);
  assert.equal(r.i, -2);
  assert.deepEqual(r.cells, []);
  assert.equal(recordPoint(r).d, null);
});

test('JBD keeps cells during normal alternating polling, omits stale cells, then resumes even if cells are unchanged', () => {
  const bat = battery();
  update(bat, summary, 1000);
  update(bat, { cells: [3.28, 3.291] }, 1100);
  const fresh = update(bat, summary, 2000);
  assert.deepEqual(fresh.cells, [3280, 3291]);
  assert.equal(recordPoint(fresh).d, 11);
  const stale = update(bat, summary, 122000);
  assert.deepEqual(stale.cells, []);
  assert.equal(recordPoint(stale).d, null);
  assert.equal(stale.v, 6.6);
  assert.deepEqual(bat.state.cells, [3.28, 3.291], 'live model keeps last received cells');
  update(bat, { cells: [3.28, 3.291] }, 123000);
  const recovered = update(bat, summary, 124000);
  assert.deepEqual(recovered.cells, fresh.cells);
  for (const format of [toCsv, toJson]){
    const back = parseLogFile(format([fresh, stale, recovered]));
    assert.deepEqual(back.map(r => r.cells), [fresh.cells, [], fresh.cells]);
    assert.equal(recordPoint(back[1]).d, null);
  }
});

test('JBD reconnect invalidates previous-link cells even before freshness timeout', () => {
  const bat = battery();
  update(bat, { cells: [3.28, 3.291] }, 1000);
  const before = update(bat, summary, 2000);
  assert.equal(recordPoint(before).d, 11);
  bat.logCellsTs = 0;
  const after = update(bat, summary, 3000);
  assert.deepEqual(after.cells, []);
  update(bat, { cells: [3.22, 3.375] }, 3100);
  assert.equal(recordPoint(update(bat, summary, 4000)).d, 155);
});

test('JBD rejects an incomplete cell frame instead of shifting cell indices', () => {
  const bat = battery();
  update(bat, { cells: [3.3, 0, 3.32] }, 1000);
  assert.deepEqual(update(bat, summary, 2000).cells, []);
});

test('JK same-frame summary still records cells, including normal trailing zero padding', () => {
  const bat = battery('JK');
  const r = update(bat, { ...summary, cells: [3.28, 3.291, 0, 0] }, 1000);
  assert.deepEqual(r.cells, [3280, 3291]);
  assert.equal(recordPoint(r).d, 11);
});


test('JBD freshness permits a missed poll but never treats clock rollback as fresh', () => {
  const bat = battery();
  update(bat, { cells: [3.28, 3.291] }, 10000);
  assert.equal(recordPoint(update(bat, summary, 13000)).d, 11);
  assert.deepEqual(update(bat, summary, 14000).cells, []);
  assert.deepEqual(update(bat, summary, 9000).cells, []);
});
