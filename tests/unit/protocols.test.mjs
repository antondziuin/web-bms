import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jbdBuildRead, makeJbdFramer, parseJbdFrame, jbdErrors, jkBuildCmd, makeJkFramer, parseJkFrame, parseJk02, parseJk04, sumCrc } from '../../js/protocols.js';
import { jbdHwInfo, jbdCells, jbdVersion, jbdFrame, jk02, jkSettings, jkDeviceInfo, chunks, le16, le32 } from '../fixtures/frames.mjs';

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);
function collect(makeFramer, parts){
  const out = [];
  const push = makeFramer(f => out.push(f));
  for (const p of parts) push(Uint8Array.from(p));
  return out;
}

test('JBD read request bytes', () => {
  assert.deepEqual([...jbdBuildRead(0x03)], [0xDD, 0xA5, 0x03, 0x00, 0xFF, 0xFD, 0x77]);
  assert.deepEqual([...jbdBuildRead(0x04)], [0xDD, 0xA5, 0x04, 0x00, 0xFF, 0xFC, 0x77]);
});

test('JBD basic info is parsed', () => {
  const p = parseJbdFrame(jbdHwInfo({ v: 5320, i: -1234, rem: 8000, full: 10000, cycles: 42, soc: 80, temps: [25, 26, 30] }));
  close(p.totalV, 53.2); close(p.current, -12.34); close(p.capRem, 80); close(p.capFull, 100);
  assert.equal(p.cycles, 42); assert.equal(p.soc, 80); assert.equal(p.balancing, true); assert.equal(p.errors, 'OK');
  close(p.temp1, 25); close(p.temp2, 26); close(p.tmos, 30);
});

test('JBD protection bits are named', () => {
  assert.equal(parseJbdFrame(jbdHwInfo({ prot: 0b10 })).errors, 'Cell undervoltage');
  assert.equal(jbdErrors(0b1000000001), 'Cell overvoltage; Discharging overcurrent');
});

test('JBD cells and version frames', () => {
  const p = parseJbdFrame(jbdCells([3300, 3310, 3250]));
  assert.deepEqual(p.cells.map(v => Math.round(v * 1000)), [3300, 3310, 3250]);
  assert.equal(parseJbdFrame(jbdVersion('JBD-SP04S034')).model, 'JBD-SP04S034');
});

test('JBD frame with non-zero status is ignored', () => {
  assert.equal(parseJbdFrame(jbdFrame(0x03, new Array(27).fill(0), 0x80)), null);
});

test('JBD framer reassembles chunks, skips junk and bad checksums', () => {
  const good = jbdHwInfo(), cells = jbdCells([3300, 3301]);
  const bad = jbdCells([3300, 3301]); bad[bad.length - 2] ^= 0xff;
  const stream = [0x00, 0x13, ...bad, ...good, ...cells];
  const frames = collect(makeJbdFramer, chunks(stream, 7));
  assert.equal(frames.length, 2);
  assert.equal(frames[0][1], 0x03);
  assert.equal(frames[1][1], 0x04);
});

test('JK command frame has the right header and checksum', () => {
  const f = jkBuildCmd(0x96);
  assert.deepEqual([...f.slice(0, 6)], [0xAA, 0x55, 0x90, 0xEB, 0x96, 0x00]);
  assert.equal(f.length, 20);
  assert.equal(f[19], sumCrc(f, 19));
});

test('JK02 24S: small 4S pack is accepted (regression)', () => {
  const p = parseJkFrame(jk02({ cells: [3300, 3301, 3302, 3303], currentMa: -5000, soc: 77 }));
  assert.equal(p.cells.filter(v => v > 0).length, 4);
  close(p.totalV, 13.206); close(p.current, -5); assert.equal(p.soc, 77);
  close(p.temp1, 25); close(p.temp2, 26); close(p.tmos, 30);
  close(p.capRem, 76); close(p.capFull, 100); assert.equal(p.cycles, 12);
  assert.equal(p.balancing, true); assert.equal(p.errors, 'OK');
});

test('JK02 24S: 20-cell pack keeps all cells', () => {
  const cells = Array.from({ length: 20 }, (_, i) => 3300 + i);
  const p = parseJkFrame(jk02({ cells }));
  assert.equal(p.cells.filter(v => v > 0).length, 20);
});

test('JK02 32S layout: values come from the shifted offsets', () => {
  const cells = Array.from({ length: 26 }, () => 3400);
  const p = parseJkFrame(jk02({ layout: 32, cells, currentMa: 12000, tmos: 415, errMask: 1 << 3, soc: 55 }));
  assert.equal(p.cells.filter(v => v > 0).length, 26);
  close(p.totalV, 88.4); close(p.current, 12); close(p.tmos, 41.5); assert.equal(p.soc, 55);
  assert.equal(p.errors, 'Cell Undervoltage');
});

test('JK02 rejects pack voltage that disagrees with the cell sum', () => {
  assert.equal(parseJk02(jk02({ cells: [3300, 3300, 3300, 3300], totalMv: 26400 }), 0), null);
});

test('JK04 parser rejects garbage', () => {
  assert.equal(parseJk04(jk02({ cells: [3300, 3301, 3302, 3303] })), null);
});

test('JK settings and device info', () => {
  const s = parseJkFrame(jkSettings({ uvp: 2800, ovp: 3650, soc100: 3450, soc0: 2900 }));
  assert.deepEqual([s.cfgUvpMv, s.cfgOvpMv, s.cfgSoc100mV, s.cfgSoc0mV], [2800, 3650, 3450, 2900]);
  assert.equal(parseJkFrame(jkDeviceInfo()).model, 'JK_B2A8S20P · HW 11.XW · SW 11.26');
});

test('JK framer: chunked frames, back-to-back frames, resync after corruption', () => {
  const a = jk02(), b = jkSettings();
  const corrupt = jk02(); corrupt[200] ^= 0x55;
  const stream = [1, 2, 3, ...corrupt.slice(0, 150), ...a, ...b, ...le16(0)];
  const frames = collect(makeJkFramer, chunks(stream, 20));
  assert.deepEqual(frames.map(f => f[4]), [0x02, 0x01]);
  assert.equal(frames[0].length, 300);
});

test('JK framer: immediate resync on truncated frame and 20-byte ACK handling', () => {
  const truncated = jk02().slice(0, 260);
  const valid = jk02({ soc: 88 });
  const ack = jkBuildCmd(0xC8, 1, 1); // 20-byte AA 55 90 EB ... sum8 response frame
  const badAck = Uint8Array.from(ack); badAck[19] ^= 0xFF;
  const out = [], acks = [];
  const push = makeJkFramer(f => out.push(f), a => acks.push(a));
  // Feed truncated (260 B) + valid (300 B) in 20-byte chunks: must emit immediately once valid finishes (560 B total)
  for (const part of chunks([...ack, ...truncated, ...valid, ...badAck, ...ack], 20)) push(Uint8Array.from(part));
  assert.equal(out.length, 1);
  assert.equal(parseJkFrame(out[0]).soc, 88);
  assert.equal(acks.length, 2);
  assert.equal(acks[0][4], 0xC8);
});

test('JK02: runtime uptime, tempSensorAbsent mask, 32S extended alarms and layout hint', () => {
  const f24 = jk02({ t1: 250, t2: 260, tmos: 300 });
  // runtime at offset 162 (u32 LE) = 123456 s; tempSensorAbsent at offset 182 = 0b011 (MOS + T1 present, T2 absent)
  f24.splice(162, 4, ...le32(123456));
  f24[182] = 0b011;
  f24[299] = sumCrc(f24, 299);
  const p24 = parseJkFrame(f24, 0);
  assert.equal(p24.uptime, 123456);
  close(p24.tmos, 30); close(p24.temp1, 25);
  assert.ok(Number.isNaN(p24.temp2), 'unplugged T2 masked by tempSensorAbsent');

  const f32 = jk02({ layout: 32, cells: Array.from({ length: 16 }, () => 3350) });
  // runtime at offset 194, extended alarm byte at 168: bit 0 (Charge MOS Abnormal) + bit 3 (0x08 Modify PWD, ignored)
  // cellWireRes at offset 80 (u16 mΩ), equCurrent at 170 (s16 mA), chargeStatus at 198, dischargeStatus at 199
  f32.splice(80, 2, ...le16(52));
  f32.splice(82, 2, ...le16(48));
  f32.splice(170, 2, ...le16(1850));
  f32.splice(194, 4, ...le32(654321));
  f32[168] = 0x01 | 0x08;
  f32[198] = 1;
  f32[199] = 0;
  f32[299] = sumCrc(f32, 299);
  const p32 = parseJkFrame(f32, 32);
  assert.equal(p32.jkLayout, 32);
  assert.equal(p32.uptime, 654321);
  assert.equal(p32.errors, 'Charge MOS Abnormal');
  assert.equal(p32.cellRes[0], 52);
  assert.equal(p32.cellRes[1], 48);
  close(p32.balCurrent, 1.85);
  assert.equal(p32.chgMos, true);
  assert.equal(p32.dsgMos, false);
});

test('JK04: full JK_B1A24S float32/f64 telemetry frame', () => {
  const f = new Uint8Array(300);
  f.set([0x55, 0xAA, 0xEB, 0x90, 0x02, 0x01], 0);
  const dv = new DataView(f.buffer);
  for (let i = 0; i < 4; i++) dv.setFloat32(6 + i * 4, 3.325, true);
  f[220] = 1; // balancing
  dv.setFloat64(230, 13.30, true); // batVol
  dv.setFloat64(238, -8.5, true);  // batCurrent
  dv.setFloat32(246, 24.5, true);  // temp1
  dv.setFloat32(250, 25.5, true);  // temp2
  dv.setFloat32(254, 31.0, true);  // tmos
  f[261] = 82; // soc
  dv.setUint32(262, 82000, true);  // capRem mAh
  dv.setUint32(266, 100000, true); // capFull mAh
  dv.setUint32(270, 19, true);     // cycles
  dv.setUint32(286, 4200, true);   // runtime
  f[299] = sumCrc(f, 299);
  const p = parseJkFrame(f, 4);
  assert.equal(p.jkLayout, 4);
  close(p.totalV, 13.3, 1e-4);
  close(p.current, -8.5, 1e-4);
  close(p.temp1, 24.5, 1e-3); close(p.temp2, 25.5, 1e-3); close(p.tmos, 31.0, 1e-3);
  assert.equal(p.balancing, true);
  assert.equal(p.soc, 82);
  close(p.capRem, 82); close(p.capFull, 100);
  assert.equal(p.cycles, 19);
  assert.equal(p.uptime, 4200);
  assert.equal(p.errors, 'OK');
});

import { parseJkLogbook, jkLogEventName, jbdBuildWrite, JBD_PROTECTION_KEYS } from '../../js/protocols.js';
import { jkLogbook, jkDeviceInfo as jkInfo, jbdCounters } from '../fixtures/frames.mjs';

test('JK logbook frame (0x05): count, entries, event names', () => {
  const p = parseJkFrame(jkLogbook([{ ts: 600, code: 0x01 }, { ts: 90000, code: 0x1D }, { ts: 90500, code: 0x6E }], 3));
  assert.equal(p.jkLogbook.count, 3);
  assert.deepEqual(p.jkLogbook.entries, [{ ts: 600, code: 1 }, { ts: 90000, code: 0x1D }, { ts: 90500, code: 0x6E }]);
  assert.equal(jkLogEventName(0x1D), 'Cell undervoltage protection');
  assert.equal(jkLogEventName(0x6E), 'Cell 11 over charge protection');
  assert.equal(jkLogEventName(0xD0), 'Cell 09 over discharge protection');
  assert.equal(jkLogEventName(0x99), 'Unknown (0x99)');
  const many = Array.from({ length: 60 }, (_, i) => ({ ts: i, code: 1 }));
  assert.equal(parseJkLogbook(jkLogbook(many, 60)).jkLogbook.entries.length, 50, 'one frame holds at most 50 entries');
});

test('JK device info carries the run time used to date logbook entries', () => {
  const p = parseJkFrame(jkInfo({ uptime: 36867600, powerOnCount: 19 }));
  assert.equal(p.uptime, 36867600); assert.equal(p.powerOnCount, 19);
});

test('JBD register write frame and protection counters', () => {
  assert.deepEqual([...jbdBuildWrite(0x00, [0x56, 0x78])], [0xDD, 0x5A, 0x00, 0x02, 0x56, 0x78, 0xFF, 0x30, 0x77]);
  assert.deepEqual([...jbdBuildWrite(0x01, [0x00, 0x00])], [0xDD, 0x5A, 0x01, 0x02, 0x00, 0x00, 0xFF, 0xFD, 0x77]);
  assert.deepEqual(parseJbdFrame(jbdCounters([2, 0, 1, 5, 3, 0, 0, 0, 0, 0, 1])), { jbdCounters: [2, 0, 1, 5, 3, 0, 0, 0, 0, 0, 1] });
  assert.deepEqual(parseJbdFrame(jbdCounters([], 0x80)), { jbdCountersError: 0x80 });
  assert.equal(JBD_PROTECTION_KEYS.length, 11);
});

import { decodeJbdSettings, JBD_SETTINGS_REGS } from '../../js/protocols.js';
import { JBD_SETTINGS, jbdRegister } from '../fixtures/frames.mjs';

test('JK settings frame: protections, balancing and switches for the BMS parameters view', () => {
  const { bmsSettings: s } = parseJkFrame(jkSettings({ full: true }));
  assert.deepEqual({ ovp: s.cellOvp, ovpRel: s.cellOvpRel, uvp: s.cellUvp, uvpRel: s.cellUvpRel, off: s.powerOff },
    { ovp: 3650, ovpRel: 3550, uvp: 2800, uvpRel: 2900, off: 2600 });
  assert.deepEqual([s.chgOc, s.chgOcDelay, s.chgOcRec, s.dsgOc, s.dsgOcDelay, s.dsgOcRec], [100, 30, 60, 150, 300, 60]);
  assert.deepEqual([s.chgOt, s.chgOtRel, s.dsgOt, s.chgUt, s.chgUtRel, s.mosOt], [65, 60, 70, -5, 3, 100]);
  assert.deepEqual([s.balStart, s.balTrigger, s.balMaxCurrent, s.balSwitch], [3000, 10, 2, true]);
  assert.deepEqual([s.cellCount, s.designCap, s.scpDelay, s.scpRec, s.chgSwitch, s.dsgSwitch], [8, 280, 1500, 5, true, true]);
  assert.ok(Number.isNaN(s.rcv) && Number.isNaN(s.rfv), 'fields the firmware leaves at 0 are not reported');
  // only the four basic fields in the frame: protections are known, the rest is not reported
  const basic = parseJkFrame(jkSettings()).bmsSettings;
  assert.equal(basic.cellOvp, 3650);
  assert.ok(Number.isNaN(basic.chgOc) && Number.isNaN(basic.designCap) && Number.isNaN(basic.cellCount));
  assert.equal(basic.chgSwitch, false, 'a zero switch byte reads as off');
  // a frame of another layout (UVP/OVP out of range) gives no parameters at all
  assert.equal(parseJkFrame(jkSettings({ uvp: 0, ovp: 0 })).bmsSettings, undefined);
});

test('JBD settings registers: answers are routed by register and decoded', () => {
  const regs = {};
  for (const reg of JBD_SETTINGS_REGS){
    const p = parseJbdFrame(jbdRegister(reg, JBD_SETTINGS[reg]));
    assert.equal(p.jbdReg, reg);
    regs[reg] = p.data;
  }
  assert.deepEqual(parseJbdFrame(jbdFrame(0x24, [], 0x80)), { jbdReg: 0x24, data: null }, 'rejected read outside factory mode');
  const s = decodeJbdSettings(regs);
  assert.deepEqual([s.designCap, s.cycleCap, s.cellCount], [100, 90, 16]);
  assert.deepEqual([s.cellOvp, s.cellOvpRel, s.cellUvp, s.cellUvpRel], [3650, 3500, 2500, 2700]);
  assert.deepEqual([s.packOvp, s.packOvpRel, s.packUvp, s.packUvpRel], [58.4, 56, 40, 43.2]);
  assert.deepEqual([s.chgOc, s.dsgOc], [50, 100], 'discharge limit is stored negative');
  assert.deepEqual([s.chgOt, s.chgOtRel, s.chgUt, s.chgUtRel, s.dsgOt, s.dsgUt].map(v => Math.round(v * 10) / 10), [55, 50, 0, 5, 60, -20]);
  assert.deepEqual([s.balStart, s.balTrigger, s.balSwitch, s.balChgOnly], [3400, 30, true, true]);
  const partial = decodeJbdSettings({ 0x24: regs[0x24] });
  assert.equal(partial.cellOvp, 3650);
  assert.ok(Number.isNaN(partial.chgOc) && partial.balSwitch === undefined, 'registers that did not answer stay unknown');
});
