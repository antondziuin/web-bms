/* Source/range selection must not be overwritten by a delayed IndexedDB refresh. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Buffer } from 'node:buffer';
import { chromium } from 'playwright';
import { parseLogFile, toJson } from '../../js/logformat.js';
import { startServer } from '../serve.mjs';

let server, browser;
before(async () => { server = await startServer(); browser = await chromium.launch(); });
after(async () => { await browser?.close(); await server?.close(); });

const row = (dev, t, v) => ({dev, name: dev, t, v, i: -1, soc: 80, cells: []});
const download = async (page, selector) => {
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click(selector)]);
  return parseLogFile(fs.readFileSync(await dl.path(), 'utf8'));
};
async function open(){
  const ctx = await browser.newContext({ locale:'en-US', acceptDownloads:true });
  await ctx.addInitScript(() => {
    localStorage.setItem('ui:offline','0');
    localStorage.setItem('log:range','6h');
    window.__reads = [];
  });
  const page = await ctx.newPage();
  await page.route('**/js/logstore.js', route => route.fulfill({contentType:'text/javascript', body:`
    export const logStoreSupported = () => true;
    export const addRecords = async () => {};
    export const pruneRecords = async () => {};
    export const clearRecords = async () => {};
    export const getRecords = from => new Promise((resolve, reject) => window.__reads.push({from,resolve,reject}));
  `}));
  await page.goto(server.url);
  if (await page.locator('#btn-close-picker').isVisible()) await page.click('#btn-close-picker');
  await page.click('#tab-log-btn');
  await page.waitForFunction(() => window.__reads.length === 1);
  return {ctx,page};
}
const resolveRead = (page, rows) => page.evaluate(rows => window.__reads.shift().resolve(rows), rows);
const openFile = (page, name, rows) => page.setInputFiles('#logFile',{name,mimeType:'application/json',buffer:Buffer.from(toJson(rows))});

test('saved-file selection wins over pending DB read and exports the displayed source', async () => {
  const {ctx,page} = await open();
  try{
    const now = Date.now(), file = [row('file-only',now,19)], db = [row('db-only',now-5000,12),row('db-only',now,13)];
    await openFile(page,'chosen.json',file);
    await resolveRead(page,db);
    await page.waitForSelector('#logFileBar:not([hidden])');
    assert.match(await page.textContent('#logFileName'),/chosen.json/);
    assert.equal(await page.locator('#logRows tr').count(),1);
    assert.equal(await page.locator('#logRows tr').first().locator('td').nth(1).textContent(),'19.00');
    for (const selector of ['#logJson','#logCsv']) assert.deepEqual((await download(page,selector)).map(r=>r.dev),['file-only']);
    await page.click('#logCloseFile');
    await page.waitForFunction(() => window.__reads.length === 1);
    await resolveRead(page,db);
    await page.waitForFunction(() => document.querySelectorAll('#logRows tr').length===2 && !document.getElementById('logBody').hidden);
    assert.equal(await page.locator('#logFileBar').isVisible(),false);
    assert.deepEqual((await download(page,'#logJson')).map(r=>r.dev),['db-only','db-only']);
  }finally{ await ctx.close(); }
});

test('new range is fetched after a pending older DB read', async () => {
  const {ctx,page} = await open();
  try{
    const now = Date.now(), old = row('db-only',now-5*3600000,12), fresh = row('db-only',now-1000,13);
    await page.click('#logRange [data-range="1h"]');
    await resolveRead(page,[old,fresh]);
    // A real IndexedDB read returns only rows from its captured range.
    await page.waitForFunction(() => window.__reads.length === 1 || document.querySelectorAll('#logRows tr').length > 0);
    assert.equal(await page.locator('#logRows tr').count(),0,'stale six-hour records must not render under one-hour selection');
    assert.equal(await page.locator('#logJson').isDisabled(),true);
    assert.ok(await page.evaluate(t=>window.__reads[0].from>t,old.t));
    await resolveRead(page,[fresh]);
    await page.waitForFunction(() => document.querySelectorAll('#logRows tr').length===1);
    assert.equal(await page.getAttribute('#logRange [data-range="1h"]','aria-pressed'),'true');
    assert.deepEqual((await download(page,'#logJson')).map(r=>r.v),[13]);
  }finally{ await ctx.close(); }
});

test('late failure from old DB source does not erase the selected file', async () => {
  const {ctx,page} = await open();
  try{
    await openFile(page,'chosen.json',[row('file-only',Date.now(),19)]);
    await page.evaluate(() => window.__reads.shift().reject(new Error('stale fixture error')));
    await page.waitForSelector('#logFileBar:not([hidden])');
    assert.equal(await page.locator('#logError').isVisible(),false);
    assert.deepEqual((await download(page,'#logJson')).map(r=>r.dev),['file-only']);
  }finally{ await ctx.close(); }
});

test('older file read cannot replace a newer file or reopen after closing', async () => {
  const {ctx,page} = await open();
  try{
    const now = Date.now(), db = [row('db-only',now,13)];
    await resolveRead(page,db);
    await page.waitForFunction(() => document.querySelectorAll('#logRows tr').length===1);
    await page.evaluate(() => {
      const read = window.File.prototype.text;
      window.__fileReads = [];
      window.File.prototype.text = function(){
        if (!this.name.startsWith('slow')) return read.call(this);
        return new Promise((resolve,reject) => window.__fileReads.push({resolve,reject}));
      };
    });
    await openFile(page,'slow-first.json',[row('old-file',now,12)]);
    await page.waitForFunction(() => window.__fileReads.length===1);
    assert.equal(await page.locator('#logCsv').isDisabled(),true);
    await openFile(page,'newest.json',[row('new-file',now,19)]);
    await page.waitForFunction(() => document.getElementById('logFileName').textContent.includes('newest.json'));
    await page.evaluate(text => window.__fileReads.shift().resolve(text),toJson([row('old-file',now,12)]));
    assert.deepEqual((await download(page,'#logCsv')).map(r=>r.dev),['new-file']);
    await openFile(page,'slow-second.json',[row('other-file',now,22)]);
    await page.waitForFunction(() => window.__fileReads.length===1);
    await page.click('#logCloseFile');
    await page.waitForFunction(() => window.__reads.length===1);
    await page.evaluate(text => window.__fileReads.shift().resolve(text),toJson([row('other-file',now,22)]));
    await resolveRead(page,db);
    await page.waitForFunction(() => !document.getElementById('logBody').hidden && !document.getElementById('logJson').disabled);
    assert.equal(await page.locator('#logFileBar').isVisible(),false);
    assert.deepEqual((await download(page,'#logJson')).map(r=>r.dev),['db-only']);
  }finally{ await ctx.close(); }
});

test('closing a file while an old DB read is pending reloads the current DB selection', async () => {
  const {ctx,page} = await open();
  try{
    const now = Date.now();
    await openFile(page,'chosen.json',[row('file-only',now,19)]);
    await page.waitForSelector('#logFileBar:not([hidden])');
    await page.click('#logCloseFile');
    assert.equal(await page.locator('#logJson').isDisabled(),true);
    await resolveRead(page,[row('stale-db',now,12)]);
    await page.waitForFunction(() => window.__reads.length===1);
    assert.equal(await page.locator('#logRows tr').count(),0);
    await resolveRead(page,[row('latest-db',now,14)]);
    await page.waitForFunction(() => document.querySelectorAll('#logRows tr').length===1);
    assert.deepEqual((await download(page,'#logJson')).map(r=>r.dev),['latest-db']);
  }finally{ await ctx.close(); }
});

test('range reload preserves a selected pack and all-pack export scope', async () => {
  const {ctx,page} = await open();
  try{
    const now = Date.now(), db = [row('pack-a',now-1000,12),row('pack-b',now,19)];
    await resolveRead(page,db);
    await page.waitForSelector('#logDevice:not([hidden])');
    await page.selectOption('#logDevice','pack-b');
    await page.click('#logRange [data-range="1h"]');
    await page.waitForFunction(() => window.__reads.length===1);
    await resolveRead(page,db);
    await page.waitForSelector('#logDevice:not([hidden])');
    assert.equal(await page.inputValue('#logDevice'),'pack-b');
    assert.equal(await page.locator('#logRows tr').first().locator('td').nth(1).textContent(),'19.00');
    assert.deepEqual((await download(page,'#logJson')).map(r=>r.dev),['pack-a','pack-b']);
  }finally{ await ctx.close(); }
});
