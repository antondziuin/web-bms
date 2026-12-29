/* JK / JBD BMS protocol: frame builders, reassembly (framers) and parsers.
   Pure functions without DOM/BLE access, so they are unit-tested in Node. */
const isNum = Number.isFinite;

export const UUID = {
  JK_SVC:'0000ffe0-0000-1000-8000-00805f9b34fb',
  JK_CHR:'0000ffe1-0000-1000-8000-00805f9b34fb',
  JBD_SVC:'0000ff00-0000-1000-8000-00805f9b34fb',
  JBD_NOTIFY:'0000ff01-0000-1000-8000-00805f9b34fb',
  JBD_CTRL:'0000ff02-0000-1000-8000-00805f9b34fb',
};

// JBD alternates the summary and cell requests once per tick.
export const JBD_POLL_MS = 1000;
export const JK_FRAME_SIZES = [300, 320, 352, 368, 384];
export const JK_ACK_SIZE = 20;

export function sumCrc(frame,len){ let c=0; for(let i=0;i<len;i++) c=(c+(frame[i]&0xFF))&0xFF; return c; }

export function jkIndexOfHeader(a, from=0, end=a.length){
  for (let i=from;i<=end-4;i++) if (a[i]===0x55&&a[i+1]===0xAA&&a[i+2]===0xEB&&a[i+3]===0x90) return i;
  return -1;
}

function jkIndexOfAck(a, from=0, end=a.length){
  for (let i=from;i<=end-4;i++) if (a[i]===0xAA&&a[i+1]===0x55&&a[i+2]===0x90&&a[i+3]===0xEB) return i;
  return -1;
}

export function jkBuildCmd(cmd,value=0,len=0){
  const frame=new Uint8Array(20);
  frame[0]=0xAA; frame[1]=0x55; frame[2]=0x90; frame[3]=0xEB; frame[4]=cmd; frame[5]=len;
  frame[6]=value&0xFF; frame[7]=(value>>8)&0xFF; frame[8]=(value>>16)&0xFF; frame[9]=(value>>>24)&0xFF;
  frame[19]=sumCrc(frame,19);
  return frame;
}

/* Reassembles 300+ byte JK frames (55 AA EB 90) and optional 20-byte command ACKs (AA 55 90 EB)
   in a compact Uint8Array buffer, resyncing immediately on truncated frames. */
export function makeJkFramer(onFrame, onAck){
  let buf = new Uint8Array(1024);
  let len = 0;
  function append(chunk){
    const n = chunk.length;
    if (!n) return;
    if (len + n > buf.length){
      let cap = buf.length;
      while (cap < len + n) cap *= 2;
      const next = new Uint8Array(cap);
      next.set(buf.subarray(0, len));
      buf = next;
    }
    buf.set(chunk, len);
    len += n;
  }
  function drop(n){
    if (n <= 0) return;
    if (n >= len){ len = 0; return; }
    buf.copyWithin(0, n, len);
    len -= n;
  }
  return function push(chunk){
    append(chunk);
    for (;;){
      const h = jkIndexOfHeader(buf, 0, len);
      const a = jkIndexOfAck(buf, 0, len);
      if (h < 0 && a < 0){ if (len > 3) drop(len - 3); return; }
      // Handle a 20-byte ACK frame (AA 55 90 EB … sum8) if it comes before the next telemetry header.
      if (a >= 0 && (h < 0 || a < h)){
        if (a > 0){ drop(a); continue; }
        if (len < JK_ACK_SIZE) return;
        if (sumCrc(buf, JK_ACK_SIZE - 1) === buf[JK_ACK_SIZE - 1]){
          const ack = buf.slice(0, JK_ACK_SIZE);
          drop(JK_ACK_SIZE);
          try{ onAck?.(ack); }catch(ex){ console.warn('JK ack', ex); }
        } else {
          drop(4);
        }
        continue;
      }
      if (h > 0) drop(h);
      if (len < JK_FRAME_SIZES[0]) return;
      const next = jkIndexOfHeader(buf, 4, len);
      const sizes = JK_FRAME_SIZES.slice();
      if (next >= JK_FRAME_SIZES[0] && !sizes.includes(next)) sizes.push(next);
      sizes.sort((x,y)=>x-y);
      let matched = 0;
      for (const size of sizes){
        if (len < size) break;
        if (sumCrc(buf, size - 1) === buf[size - 1]){ matched = size; break; }
      }
      if (matched){
        const frame = buf.slice(0, matched);
        drop(matched);
        try{ onFrame(frame); }catch(ex){ console.warn('JK parse', ex); }
        continue;
      }
      // Resync immediately if another frame header already landed (truncated frame), or once too long.
      if (next > 0 || len >= 512){ drop(next > 0 ? next : 4); continue; }
      return;
    }
  };
}

const jk = {
  u16(d,i){ return ((d[i+1]<<8)|d[i]) & 0xFFFF; },
  s16(d,i){ const v=jk.u16(d,i); return (v&0x8000)? (v-0x10000): v; },
  u32(d,i){ return ((jk.u16(d,i+2)<<16)|jk.u16(d,i))>>>0; },
  s32(d,i){ const v=jk.u32(d,i); return (v&0x80000000)? (v-0x100000000): v; },
};

export function parseJkFrame(d, layoutHint){
  const type=d[4];
  if (type===0x01) return parseJkSettings(d);
  if (type===0x02){
    if (layoutHint === 32) return parseJk02(d,32) || parseJk02(d,0) || parseJk04(d);
    if (layoutHint === 4) return parseJk04(d) || parseJk02(d,0) || parseJk02(d,32);
    return parseJk02(d,0) || parseJk02(d,32) || parseJk04(d);
  }
  if (type===0x03) return parseJkDeviceInfo(d);
  if (type===0x05) return parseJkLogbook(d);
  return null;
}

export function parseJkDeviceInfo(d){
  const ascii = (a,b)=> String.fromCharCode(...d.slice(a,b)).replace(/[^\x20-\x7e]/g,'').trim();
  const model = ascii(6,22), hw = ascii(22,30), sw = ascii(30,38);
  const s = [model, hw && `HW ${hw}`, sw && `SW ${sw}`].filter(Boolean).join(' · ');
  // why: время записей журнала BMS отсчитывается в секундах работы — по uptime пересчитываем его в дату
  const uptime = d.length > 46 ? jk.u32(d, 38) : NaN, powerOnCount = d.length > 46 ? jk.u32(d, 42) : NaN;
  return s ? { model: s, uptime, powerOnCount } : null;
}

export function parseJkSettings(d){
  const uvp = jk.u32(d,10), ovp = jk.u32(d,18);
  const soc100 = jk.u32(d,30), soc0 = jk.u32(d,34);
  const okU = uvp>1000 && uvp<5000;
  const okO = ovp>2000 && ovp<5000;
  const okS = soc100>soc0 && soc100<5000 && soc0>1000;
  return {
    cfgUvpMv: okU?uvp:NaN, cfgOvpMv: okO?ovp:NaN,
    cfgSoc0mV: okS?soc0:NaN, cfgSoc100mV: okS?soc100:NaN,
    // why: у старых JK кадр настроек другой раскладки — тогда UVP/OVP не проходят проверку и остальное не читаем
    bmsSettings: okU && okO && d.length >= 142 ? decodeJkSettings(d) : undefined,
  };
}

/* ---------- BMS settings (read-only view) ----------
   One normalized object for both BMS kinds; a field is NaN / undefined when the BMS does not report it
   or the value is out of a sane range. Units: cell mV, pack V, A, °C, s, µs, Ah; switches are booleans. */
const inRange = (v, lo, hi) => isNum(v) && v >= lo && v <= hi ? v : NaN;
const cellMv = v => inRange(v, 1000, 5000);
const tempC = v => inRange(v, -60, 150);
const flag = b => b === 0 || b === 1 ? b === 1 : undefined;

/* JK02 settings frame (type 0x01): u32 little-endian fields; layout follows syssi/esphome-jk-bms. */
export function decodeJkSettings(d){
  const u = i => jk.u32(d, i), s = i => jk.s32(d, i);
  const amps = i => inRange(u(i) * 0.001, 0.001, 1000);
  const secs = i => inRange(u(i), 0, 100000);
  return {
    cellUvp: cellMv(u(10)), cellUvpRel: cellMv(u(14)), cellOvp: cellMv(u(18)), cellOvpRel: cellMv(u(22)),
    balTrigger: inRange(u(26), 1, 1000), soc100: cellMv(u(30)), soc0: cellMv(u(34)),
    rcv: cellMv(u(38)), rfv: cellMv(u(42)), powerOff: cellMv(u(46)),
    chgOc: amps(50), chgOcDelay: secs(54), chgOcRec: secs(58),
    dsgOc: amps(62), dsgOcDelay: secs(66), dsgOcRec: secs(70),
    scpRec: secs(74), balMaxCurrent: inRange(u(78) * 0.001, 0.001, 50),
    chgOt: tempC(s(82) * 0.1), chgOtRel: tempC(s(86) * 0.1), dsgOt: tempC(s(90) * 0.1), dsgOtRel: tempC(s(94) * 0.1),
    chgUt: tempC(s(98) * 0.1), chgUtRel: tempC(s(102) * 0.1), mosOt: tempC(s(106) * 0.1), mosOtRel: tempC(s(110) * 0.1),
    cellCount: inRange(u(114), 1, 32), chgSwitch: flag(d[118]), dsgSwitch: flag(d[122]), balSwitch: flag(d[126]),
    designCap: inRange(u(130) * 0.001, 0.001, 10000), scpDelay: inRange(u(134), 1, 1000000), balStart: cellMv(u(138)),
  };
}

export function parseJk02(d,off){
  const nCells = off ? 32 : 24;
  if (d.length < 154+off) return null;
  const cells=[];
  for (let i=0;i<nCells;i++) cells.push(jk.u16(d,6+i*2)*0.001);
  const act = cells.filter(v=>v>0);
  if (!act.length || act.some(v=>v<0.5 || v>5)) return null;

  const totalV = jk.u32(d,118+off) * 0.001;
  const sum = act.reduce((a,b)=>a+b,0);
  // why: проверяем, что напряжение пакета согласуется с суммой ячеек — отсекает неверную раскладку
  if (!(totalV >= 1.5*act.length && totalV <= 5.0*act.length)) return null;
  if (Math.abs(totalV - sum) > Math.max(0.5, sum*0.1)) return null;

  // Per-cell balance wire resistance (mΩ, u16 at offset 64 for 24S or 80 for 32S)
  const resOff = off ? 80 : 64;
  const cellRes = [];
  let hasRes = false;
  if (d.length >= resOff + nCells * 2){
    for (let i=0;i<nCells;i++){
      const r = jk.u16(d, resOff + i * 2);
      cellRes.push(r > 0 && r < 10000 ? r : NaN);
      if (cells[i] > 0 && r > 0 && r < 10000) hasRes = true;
    }
  }

  const current = jk.s32(d,126+off) * 0.001;
  let temp1 = jk.s16(d,130+off)*0.1, temp2 = jk.s16(d,132+off)*0.1;
  let tmos = off ? jk.s16(d,112+off)*0.1 : jk.s16(d,134+off)*0.1;
  // tempSensorAbsent (offset 182 / 214): bit 0 = MOS, bit 1 = T1, bit 2 = T2 (0 = field unused)
  const sensorMask = d.length > 182+off ? d[182+off] : 0;
  if (sensorMask){
    if (!(sensorMask & 1)) tmos = NaN;
    if (!(sensorMask & 2)) temp1 = NaN;
    if (!(sensorMask & 4)) temp2 = NaN;
  }
  const errPos = off ? 134+off : 136+off;
  const errMask = (d[errPos]<<8) | d[errPos+1];
  const extMask = off && d.length > errPos+2 ? d[errPos+2] : 0;
  const balCurrent = jk.s16(d, 138+off) * 0.001;
  const balStatus = d[140+off];
  const soc = d[141+off];
  const runtime = d.length >= 166+off ? jk.u32(d,162+off) : 0;
  // MOSFET status: JK_BXAXS_XP (off=32) uses separate bytes 198=CHG, 199=DSG; JK_B1A24S_P/32S_P uses bitmask at 166+off
  let chgMos, dsgMos;
  if (d.length > 167+off){
    const m0 = d[166+off], m1 = d[167+off];
    if (off && (runtime > 0 || sensorMask > 0 || m0 > 0 || m1 > 0)){
      if (m0 <= 1 && m1 <= 1){ chgMos = m0 === 1; dsgMos = m1 === 1; }
      else if (m0 <= 3 && m1 === 0){ chgMos = !!(m0 & 1); dsgMos = !!(m0 & 2); }
    } else if (!off && m0 > 0 && m0 <= 3){
      chgMos = !!(m0 & 1); dsgMos = !!(m0 & 2);
    }
  }
  return {
    jkLayout: off,
    cells,
    cellRes: hasRes ? cellRes : undefined,
    totalV, current, temp1, temp2,
    tmos: (tmos > -40 && tmos < 150) ? tmos : NaN,
    balancing: balStatus !== 0x00,
    balCurrent: Math.abs(balCurrent) < 50 ? balCurrent : NaN,
    chgMos, dsgMos,
    soc: soc <= 100 ? soc : NaN,
    capRem: jk.u32(d,142+off)*0.001,
    capFull: jk.u32(d,146+off)*0.001 || NaN,
    cycles: jk.u32(d,150+off),
    uptime: runtime > 0 ? runtime : NaN,
    errors: jkErrors(errMask, extMask),
  };
}

/* Older JK_B1A24S / JK04 float32/f64 cell-info frame (300 bytes). */
export function parseJk04(d){
  const bytes = d instanceof Uint8Array ? d : Uint8Array.from(d);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const cells=[];
  for (let i=0;i<24;i++){ const pos=6+i*4; if (pos+4>bytes.length) break; cells.push(dv.getFloat32(pos,true)); }
  const act = cells.filter(v=>isNum(v) && v>0);
  if (!act.length || cells.some(v=>!isNum(v) || v<0 || v>5) || act.some(v=>v<0.5)) return null;
  const sum = act.reduce((a,b)=>a+b,0);
  if (bytes.length < 290) return { jkLayout: 4, cells, totalV: sum };
  const rawV = dv.getFloat64(230, true);
  const totalV = isNum(rawV) && rawV >= 1.5*act.length && rawV <= 5.0*act.length && Math.abs(rawV - sum) <= Math.max(0.5, sum*0.1) ? rawV : sum;
  const rawI = dv.getFloat64(238, true);
  const t1 = dv.getFloat32(246, true), t2 = dv.getFloat32(250, true), tm = dv.getFloat32(254, true);
  const soc = bytes[261];
  const errMask = (bytes[258]<<8) | bytes[259];
  const runtime = jk.u32(bytes, 286);
  return {
    jkLayout: 4,
    cells, totalV,
    current: isNum(rawI) && Math.abs(rawI) < 2000 ? rawI : NaN,
    temp1: tempC(t1), temp2: tempC(t2), tmos: tempC(tm),
    balancing: bytes[220] !== 0x00,
    soc: soc <= 100 ? soc : NaN,
    capRem: jk.u32(bytes, 262) * 0.001,
    capFull: jk.u32(bytes, 266) * 0.001 || NaN,
    cycles: jk.u32(bytes, 270),
    uptime: runtime > 0 ? runtime : NaN,
    errors: jkErrors(errMask),
  };
}

export function jkErrors(mask, extMask = 0){
  if (!(mask > 0) && !(extMask > 0)) return 'OK';
  const names=['Charge Overtemp','Charge Undertemp','Coprocessor comm','Cell Undervoltage','Pack Undervoltage','Discharge Overcurrent','Discharge Short','Discharge Overtemp','Wire Resistance','MOSFET Overtemp','Cell Count Mismatch','Current Sensor Anomaly','Cell Overvoltage','Pack Overvoltage','Charge Overcurrent','Charge Short'];
  const list=[]; for(let i=0;i<names.length;i++) if(mask&(1<<i)) list.push(names[i]);
  // JK_BXAXS_XP extended sysAlarm byte (bits 16..23); bit 19 (0x08, "Modify PWD in time") is informational only
  const extNames=['Charge MOS Abnormal','Discharge MOS Abnormal','GPS Disconnected',null,'Discharge On Failed','Battery Overtemp Alarm','Temp Sensor Abnormal','PL Module Abnormal'];
  if (extMask > 0) for(let i=0;i<extNames.length;i++) if(extNames[i] && (extMask&(1<<i))) list.push(extNames[i]);
  return list.length ? list.join('; ') : 'OK';
}

export function jbdChecksum(data,offset,len){ let sum=0; for(let i=0;i<len;i++) sum=(sum - (data[offset+i]&0xFF))&0xFFFF; return sum; }

export function jbdBuildRead(reg){
  const frame = new Uint8Array(7);
  frame[0]=0xDD; frame[1]=0xA5; frame[2]=reg; frame[3]=0x00;
  const crc = jbdChecksum(frame,2,2);
  frame[4]=(crc>>8)&0xFF; frame[5]=crc&0xFF; frame[6]=0x77;
  return frame;
}

export function makeJbdFramer(onFrame){
  let buf = [];
  return function push(chunk){
    for (const b of chunk) buf.push(b);
    for (;;){
      const s = buf.indexOf(0xDD);
      if (s < 0){ buf = []; return; }
      if (s > 0) buf = buf.slice(s);
      if (buf.length < 7) return;
      const dataLen = buf[3];
      const frameLen = 4 + dataLen + 3;
      if (buf.length < frameLen) return;
      if (buf[frameLen-1] !== 0x77){ buf = buf.slice(1); continue; }
      const crcRemote = ((buf[frameLen-3] << 8) | buf[frameLen-2]) & 0xFFFF;
      const crcLocal = jbdChecksum(buf, 2, 2 + dataLen);
      if (crcLocal !== crcRemote){ buf = buf.slice(1); continue; }
      const frame = buf.slice(0, frameLen);
      buf = buf.slice(frameLen);
      try{ onFrame(frame); }catch(ex){ console.warn('JBD parse', ex); }
    }
  };
}

const jbd = {
  u16(d,i){ return ((d[i]<<8)|d[i+1])&0xFFFF; },
  s16(d,i){ const v=jbd.u16(d,i); return (v&0x8000) ? v-0x10000 : v; },
  u32(d,i){ return ((jbd.u16(d,i)<<16)|jbd.u16(d,i+2))>>>0; },
};

export function parseJbdFrame(frame){
  const fn = frame[1], status = frame[2], len = frame[3];
  const data = frame.slice(4, 4 + len);
  if (fn === 0xAA) return status === 0x00 ? { jbdCounters: parseJbdCounters(data) } : { jbdCountersError: status };
  if (JBD_SETTINGS_REGS.includes(fn)) return { jbdReg: fn, data: status === 0x00 ? data : null };
  if (status !== 0x00) return null;
  if (fn === 0x03) return parseJbdHwInfo(data);
  if (fn === 0x04) return parseJbdCells(data);
  if (fn === 0x05) return parseJbdVersion(data);
  return null;
}

export function parseJbdHwInfo(d){
  if (d.length < 23) return null;
  const tempCnt = Math.min(d[22], 6, Math.floor((d.length-23)/2));
  const temps=[]; for(let i=0;i<tempCnt;i++) temps.push((jbd.u16(d,23+i*2)-2731)*0.1);
  const errMask = jbd.u16(d,16);
  const fet = d[20];
  return {
    totalV: jbd.u16(d,0)*0.01,
    current: jbd.s16(d,2)*0.01,
    capRem: jbd.u16(d,4)*0.01,
    capFull: jbd.u16(d,6)*0.01 || NaN,
    cycles: jbd.u16(d,8),
    balancing: jbd.u32(d,12) !== 0,
    chgMos: !!(fet & 1),
    dsgMos: !!(fet & 2),
    errors: jbdErrors(errMask),
    soc: d[19],
    temp1: temps[0] ?? NaN, temp2: temps[1] ?? NaN, tmos: temps[2] ?? NaN,
  };
}

export function parseJbdCells(d){
  if (d.length<2 || d.length>64 || (d.length%2)!==0) return null;
  const cells=[]; for(let i=0;i<d.length/2;i++) cells.push(jbd.u16(d,i*2)*0.001);
  return { cells };
}

export function parseJbdVersion(d){
  const s = String.fromCharCode(...d).replace(/[^\x20-\x7e]/g,'').trim();
  return s ? { model: s } : null;
}

export function jbdErrors(mask){
  if (!mask) return 'OK';
  const names=['Cell overvoltage','Cell undervoltage','Pack overvoltage','Pack undervoltage','Charging over temperature','Charging under temperature','Discharging over temperature','Discharging under temperature','Charging overcurrent','Discharging overcurrent','Short circuit','IC front-end error','Mosfet Software Lock','Charge timeout Close','Unknown(0x0E)','Unknown(0x0F)'];
  const out=[]; for(let i=0;i<names.length;i++) if(mask&(1<<i)) out.push(names[i]);
  return out.join('; ');
}

/* ---------- JK logbook (event log kept in the BMS memory) ----------
   Command 0xA1 → frame type 0x05: u32 entry count at 6, then entries of 5 bytes from offset 11:
   u32 time (seconds of BMS run time) + u8 event code; at most 50 entries per frame.
   Layout and event names follow syssi/esphome-jk-bms (Apache-2.0), components/jk_bms_ble. */
export const JK_LOGBOOK_MAX = 50;
const JK_LOG_EVENTS = {
  0x01: "Boot",
  0x02: "Shutdown",
  0x03: "APP close charge",
  0x04: "APP open charge",
  0x05: "APP close discharge",
  0x06: "APP open discharge",
  0x07: "Remote close charge",
  0x08: "Remote open charge",
  0x09: "Remote close discharge",
  0x0A: "Remote open discharge",
  0x0B: "MOS over temperature protection",
  0x0C: "MOS over-temperature protection is released",
  0x0D: "Abnormal current sensor",
  0x0E: "Abnormal release of current sensor",
  0x0F: "Abnormal coprocessor communication",
  0x10: "Abnormal cancellation of coprocessor communication",
  0x11: "Cell overcharge protection",
  0x12: "Cell overcharge protection is released",
  0x13: "Battery overcharge protection",
  0x14: "Battery overcharge protection is released",
  0x15: "Charge overcurrent protection",
  0x16: "Charge overcurrent protection is released",
  0x17: "Charge short circuit protection",
  0x18: "Charge short circuit protection is released",
  0x19: "Charge over temperature protection",
  0x1A: "Charge over temperature protection is released",
  0x1B: "Charge low temperature protection",
  0x1C: "Charge low temperature protection is released",
  0x1D: "Cell undervoltage protection",
  0x1E: "Cell undervoltage protection is released",
  0x1F: "Battery undervoltage protection",
  0x20: "Battery undervoltage protection is released",
  0x21: "Discharge overcurrent protection",
  0x22: "Discharge overcurrent protection is released",
  0x23: "Discharge short circuit protection",
  0x24: "Discharge short circuit protection released",
  0x25: "Discharge over temperature protection",
  0x26: "Discharge over-temperature protection is released",
  0x27: "Reset Watch-Dog",
  0x28: "Discharge level 2 short circuit protection",
  0x29: "Manually enable the emergency mode",
  0x2A: "Manually turn off the emergency mode",
  0x2B: "Turn off the emergency mode automatically",
  0x2C: "APP to turn it off",
  0x2D: "Button to turn it off",
  0x2E: "Discharge On Failed",
  0x2F: "RS485 power off",
  0x30: "CAN charge off",
  0x31: "CAN charge on",
  0x32: "CAN discharge off",
  0x33: "CAN discharge on",
  0x34: "RS485 charge off",
  0x35: "RS485 charge on",
  0x36: "RS485 discharge off",
  0x37: "RS485 discharge on",
  0x38: "Enter sleep",
  0x39: "Charge MOS abnormal",
  0x3A: "Discharge MOS abnormal",
  0x3B: "Time calibration",
  0x3C: "Cells Count Incorrect",
  0x3D: "Button Emergency On",
  0x3E: "Button Emergency Off",
  0x3F: "Button Forced Heating",
  0x40: "Discharge OCP II",
  0x41: "Discharge OCP III",
  0x42: "SCP Release Failed",
  0x43: "Factory setting LION",
  0x44: "Factory setting LFP",
  0x45: "Factory setting LTO",
  0x46: "Remote Emergency On",
  0x47: "Remote Emergency Off",
  0x48: "Discharge under temperature protection",
  0x49: "Discharge under temperature protection Release",
};
export function jkLogEventName(code){
  if (JK_LOG_EVENTS[code]) return JK_LOG_EVENTS[code];
  if (code >= 0x64 && code <= 0x83) return `Cell ${String(code - 0x63).padStart(2, '0')} over charge protection`;
  if (code >= 0xC8 && code <= 0xE7) return `Cell ${String(code - 0xC7).padStart(2, '0')} over discharge protection`;
  return `Unknown (0x${code.toString(16).toUpperCase().padStart(2, '0')})`;
}
export function parseJkLogbook(d){
  const count = jk.u32(d, 6);
  const entries = [];
  for (let i = 0; i < Math.min(count, JK_LOGBOOK_MAX); i++){
    const pos = 11 + i * 5;
    if (pos + 5 > d.length - 1) break;
    entries.push({ ts: jk.u32(d, pos), code: d[pos + 4] });
  }
  return { jkLogbook: { count, entries } };
}

/* ---------- JBD protection counters (register 0xAA) ----------
   u16 big-endian counters in this order; reading may require factory mode (write 0x5678 to reg 0x00,
   leave with 0x0000 to reg 0x01, which exits without saving). */
export const JBD_PROTECTION_KEYS = ['sc','chgoc','dsgoc','covp','cuvp','chgot','chgut','dsgot','dsgut','povp','puvp'];
export function jbdBuildWrite(reg, data){
  const frame = new Uint8Array(7 + data.length);
  frame[0]=0xDD; frame[1]=0x5A; frame[2]=reg; frame[3]=data.length;
  frame.set(data, 4);
  const crc = jbdChecksum(frame, 2, 2 + data.length);
  frame[4 + data.length]=(crc>>8)&0xFF; frame[5 + data.length]=crc&0xFF; frame[6 + data.length]=0x77;
  return frame;
}
export function parseJbdCounters(d){
  const counts = [];
  for (let i = 0; i + 1 < d.length; i += 2) counts.push(jbd.u16(d, i));
  return counts;
}

/* ---------- JBD settings (EEPROM registers, readable only in factory mode) ----------
   Each register is a u16 big-endian answer to a plain read (DD A5 reg 00 …). Register map as in
   the JBD communication protocol and sshoecraft/jbdtool. */
export const JBD_SETTINGS_REGS = [0x10, 0x11, 0x18, 0x19, 0x1A, 0x1B, 0x1C, 0x1D, 0x1E, 0x1F,
  0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2A, 0x2B, 0x2D, 0x2F];
/* regs: { [register]: byte array }; missing registers give NaN / undefined. */
export function decodeJbdSettings(regs){
  const u = r => regs[r]?.length >= 2 ? jbd.u16(regs[r], 0) : NaN;
  const kelvin = r => tempC((u(r) - 2731) * 0.1);
  const packV = r => inRange(u(r) * 0.01, 1, 200);
  const func = u(0x2D), dsg = u(0x29);
  return {
    designCap: inRange(u(0x10) * 0.01, 0.01, 10000), cycleCap: inRange(u(0x11) * 0.01, 0.01, 10000),
    chgOt: kelvin(0x18), chgOtRel: kelvin(0x19), chgUt: kelvin(0x1A), chgUtRel: kelvin(0x1B),
    dsgOt: kelvin(0x1C), dsgOtRel: kelvin(0x1D), dsgUt: kelvin(0x1E), dsgUtRel: kelvin(0x1F),
    packOvp: packV(0x20), packOvpRel: packV(0x21), packUvp: packV(0x22), packUvpRel: packV(0x23),
    cellOvp: cellMv(u(0x24)), cellOvpRel: cellMv(u(0x25)), cellUvp: cellMv(u(0x26)), cellUvpRel: cellMv(u(0x27)),
    // why: ток разряда хранится со знаком «минус», показываем модуль
    chgOc: inRange(u(0x28) * 0.01, 0.01, 1000), dsgOc: inRange((dsg & 0x8000 ? 0x10000 - dsg : dsg) * 0.01, 0.01, 1000),
    balStart: cellMv(u(0x2A)), balTrigger: inRange(u(0x2B), 1, 1000),
    balSwitch: isNum(func) ? !!(func & 0x04) : undefined, balChgOnly: isNum(func) ? !!(func & 0x08) : undefined,
    cellCount: inRange(u(0x2F), 1, 32),
  };
}
