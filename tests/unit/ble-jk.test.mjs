import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDriver, makeJk } from '../../js/ble.js';
import { UUID } from '../../js/protocols.js';
import { jk02, jkSettings, jkDeviceInfo, jkLogbook, chunks } from '../fixtures/frames.mjs';

function makeFakeJkServer(onCmd){
  const listeners = new Set();
  const chr = {
    properties: { write: true, writeWithoutResponse: true, notify: true },
    addEventListener(ev, fn){ if (ev === 'characteristicvaluechanged') listeners.add(fn); },
    removeEventListener(ev, fn){ if (ev === 'characteristicvaluechanged') listeners.delete(fn); },
    async startNotifications(){},
    async stopNotifications(){},
    async writeValueWithoutResponse(frame){ onCmd(Uint8Array.from(frame), emit); },
  };
  function emit(bytes){
    for (const part of chunks(bytes, 20)){
      const value = new DataView(Uint8Array.from(part).buffer);
      for (const fn of [...listeners]) fn({ target: { value } });
    }
  }
  const svcLookups = [];
  const server = {
    connected: true,
    async getPrimaryService(uuid){
      svcLookups.push(uuid);
      if (uuid === UUID.JK_SVC) return { async getCharacteristic(){ return chr; } };
      throw new Error('NotFound');
    },
  };
  return { server, svcLookups, emit };
}

test('createDriver probes services in parallel and reuses the JK service without a second lookup', async () => {
  const { server, svcLookups } = makeFakeJkServer(() => {});
  const drv = await createDriver(server, () => {});
  assert.equal(drv.kind, 'JK');
  assert.equal(svcLookups.filter(u => u === UUID.JK_SVC).length, 1, 'JK service fetched only once');
});

test('JK handshake sends 0x96 first, paces 0x97 by >=20 ms, and delivers telemetry + device info', async () => {
  const writes = [];
  const updates = [];
  const { server } = makeFakeJkServer((frame, emit) => {
    writes.push({ cmd: frame[4], ts: Date.now() });
    if (frame[4] === 0x96){
      setTimeout(() => { emit(jkSettings({ full: true })); emit(jk02({ soc: 81 })); }, 5);
    }
    if (frame[4] === 0x97){
      setTimeout(() => emit(jkDeviceInfo({ model: 'JK_B2A8S20P', uptime: 9999 })), 5);
    }
  });
  const drv = await makeJk(server, p => updates.push(p));
  await drv.start();
  await drv.stop();
  assert.deepEqual(writes.map(w => w.cmd), [0x96, 0x97]);
  assert.ok(writes[1].ts - writes[0].ts >= 18, `expected >=20 ms pace, got ${writes[1].ts - writes[0].ts} ms`);
  assert.ok(updates.some(u => u.soc === 81), 'live telemetry received');
  assert.ok(updates.some(u => u.uptime === 9999), 'device info received');
});

test('JK startup watchdog retries dropped 0x96 quickly even when 0x03 arrived', async () => {
  let req96 = 0;
  const updates = [];
  const { server } = makeFakeJkServer((frame, emit) => {
    if (frame[4] === 0x96){
      req96++;
      if (req96 >= 2) setTimeout(() => emit(jk02({ soc: 64 })), 5); // first 0x96 dropped
    }
    if (frame[4] === 0x97){
      setTimeout(() => emit(jkDeviceInfo({ uptime: 500 })), 5);
    }
  });
  const drv = await makeJk(server, p => updates.push(p));
  const t0 = Date.now();
  await drv.start();
  const deadline = Date.now() + 2500;
  while (!updates.some(u => u.soc === 64) && Date.now() < deadline) await new Promise(r => setTimeout(r, 30));
  const elapsed = Date.now() - t0;
  await drv.stop();
  assert.ok(req96 >= 2, 'watchdog retried 0x96');
  assert.ok(updates.some(u => u.soc === 64), 'recovered live telemetry');
  assert.ok(elapsed < 2200, `expected fast recovery <2.2 s, took ${elapsed} ms`);
});

test('JK readLogbook retries 0xA1 once if the first request drops', async () => {
  let reqA1 = 0;
  const { server } = makeFakeJkServer((frame, emit) => {
    if (frame[4] === 0x96) setTimeout(() => emit(jk02()), 5);
    if (frame[4] === 0x97) setTimeout(() => emit(jkDeviceInfo()), 5);
    if (frame[4] === 0xA1){
      reqA1++;
      if (reqA1 >= 2) setTimeout(() => emit(jkLogbook([{ ts: 42, code: 0x01 }])), 5);
    }
  });
  const drv = await makeJk(server, () => {});
  await drv.start();
  const logbook = await drv.readLogbook();
  await drv.stop();
  assert.equal(reqA1, 2);
  assert.equal(logbook.entries.length, 1);
  assert.equal(logbook.entries[0].ts, 42);
});
