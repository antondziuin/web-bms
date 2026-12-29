/* BLE drivers: wrap a GATT server, stream parsed updates to onData. */
import { UUID, jkBuildCmd, makeJkFramer, parseJkFrame, jbdBuildRead, jbdBuildWrite, makeJbdFramer, parseJbdFrame, JBD_SETTINGS_REGS, decodeJbdSettings, JBD_POLL_MS } from './protocols.js';
import { sleep, withTimeout } from './util.js';

async function writeChr(chr, frame){
  const p = chr.properties || {};
  const primary = p.writeWithoutResponse && chr.writeValueWithoutResponse ? 'wo'
    : p.write && chr.writeValueWithResponse ? 'w' : 'legacy';
  const call = kind => kind==='wo' ? chr.writeValueWithoutResponse(frame)
    : kind==='w' ? chr.writeValueWithResponse(frame) : chr.writeValue(frame);
  try{ await call(primary); }
  catch(e){
    const alt = primary==='wo' ? (chr.writeValueWithResponse ? 'w' : 'legacy') : (chr.writeValueWithoutResponse ? 'wo' : 'legacy');
    if (alt === primary) throw e;
    await call(alt);
  }
}

/* JK BLE timings modeled after the native enjPower/JK app:
   - 50 ms after CCCD enable (BleService.enableBle)
   - 20 ms minimum gap between writes so writeWithoutResponse packets do not collide in the BLE-UART chip
   - serialized 0x97 -> 0x03 -> 0x96 handshake (required by HW 11A / SW 11.52, which emits a 0x01+0x03 burst
     on 0x96 and drops colliding 0x97 writes, never starting 0x02 streaming) */
const JK_NOTIFY_SETTLE_MS = 50;
const JK_WRITE_GAP_MS = 20;
const JK_HANDSHAKE_WAIT_MS = 500;
const JK_STARTUP_RETRY_MS = 2000;
const JK_STALL_MS = 3000;
const JK_WATCHDOG_TICK_MS = 500;

export function makeWriter(chr, minGapMs = 0){
  let chain = Promise.resolve();
  let lastDone = 0;
  return frame => {
    const p = chain.then(async ()=>{
      if (minGapMs > 0 && lastDone){
        const wait = minGapMs - (Date.now() - lastDone);
        if (wait > 0) await sleep(wait);
      }
      try{ await writeChr(chr, frame); }
      finally{ lastDone = Date.now(); }
    });
    chain = p.catch(()=>{});
    return p;
  };
}

export async function makeJk(server, onData, onRaw, preSvc){
  const svc = preSvc || await server.getPrimaryService(UUID.JK_SVC);
  const chr = await svc.getCharacteristic(UUID.JK_CHR);
  const write = makeWriter(chr, JK_WRITE_GAP_MS);
  let lastLiveRx = 0;
  let lastKickTs = 0;
  let gotInfo = false;
  let gotInfoFrom97 = false;
  let startupRetries = 0;
  let stallRetries = 0;
  let infoRetries = 0;
  let kicking = false;
  let stopped = false;
  let layoutHint = undefined;
  let watchdog = null;
  let logbookWaiter = null;
  const frameWaiters = new Map(); // frameType -> Set<finish(ok)>

  function waitFrame(types, ms){
    return new Promise(resolve => {
      let done = false;
      const finish = ok => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        for (const t of types) frameWaiters.get(t)?.delete(finish);
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), ms);
      for (const t of types){
        let set = frameWaiters.get(t);
        if (!set){ set = new Set(); frameWaiters.set(t, set); }
        set.add(finish);
      }
    });
  }
  function notifyWaiters(type){
    const set = frameWaiters.get(type);
    if (!set) return;
    for (const fn of [...set]) fn(true);
  }
  function cancelWaiters(){
    for (const set of frameWaiters.values()) for (const fn of [...set]) fn(false);
    frameWaiters.clear();
  }

  const framer = makeJkFramer(frame=>{
    onRaw?.(frame);
    const type = frame[4];
    const p = parseJkFrame(frame, layoutHint);
    if (p?.jkLogbook){
      notifyWaiters(type);
      logbookWaiter?.(p.jkLogbook);
      logbookWaiter = null;
      return;
    }
    if (p){
      if (type === 0x02){
        lastLiveRx = Date.now();
        startupRetries = 0;
        stallRetries = 0;
        if (p.jkLayout !== undefined) layoutHint = p.jkLayout;
      } else if (type === 0x03){
        gotInfo = true;
        if (layoutHint === undefined && typeof p.model === 'string' && p.model.startsWith('JK_')) layoutHint = 32;
      }
      notifyWaiters(type);
      onData(p);
    }
  });
  function onNotify(ev){
    const view = ev.target.value;
    framer(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
  }
  async function handshake(){
    // Send 0x97 (device info -> single 0x03 frame) FIRST, wait for 0x03 + settle gap so the BLE-UART
    // chip is idle, then send 0x96 (0x01 settings + continuous 0x02 cell stream). Matches native enjPower.
    const gotDevInfo = waitFrame([0x03], JK_HANDSHAKE_WAIT_MS);
    await write(jkBuildCmd(0x97)).catch(()=>{});
    const infoOk = await gotDevInfo;
    if (infoOk) gotInfoFrom97 = true;
    if (!server.connected || stopped) return;
    if (infoOk) await sleep(JK_WRITE_GAP_MS);
    if (!server.connected || stopped) return;
    await write(jkBuildCmd(0x96)).catch(()=>{});
    lastKickTs = Date.now();
  }
  async function start(){
    stopped = false;
    chr.addEventListener('characteristicvaluechanged', onNotify);
    await chr.startNotifications();
    await sleep(JK_NOTIFY_SETTLE_MS);
    if (!server.connected || stopped) return;
    kicking = true;
    try{ await handshake(); }
    finally{ kicking = false; }
    if (!server.connected || stopped) return;
    watchdog = setInterval(()=>{
      if (!server.connected || stopped || kicking) return;
      const now = Date.now();
      if (!lastLiveRx){
        if (now - lastKickTs >= JK_STARTUP_RETRY_MS){
          startupRetries++;
          lastKickTs = now;
          if (!gotInfoFrom97 || startupRetries >= 2){
            kicking = true;
            handshake().finally(()=>{ kicking = false; });
          } else {
            write(jkBuildCmd(0x96)).catch(()=>{});
          }
        }
        return;
      }
      if (now - lastLiveRx > JK_STALL_MS && now - lastKickTs >= JK_STALL_MS){
        stallRetries++;
        lastKickTs = now;
        if (stallRetries >= 2){
          kicking = true;
          handshake().finally(()=>{ kicking = false; });
        } else {
          write(jkBuildCmd(0x96)).catch(()=>{});
        }
      } else if (!gotInfo && infoRetries < 2 && now - lastKickTs >= 1500){
        infoRetries++;
        lastKickTs = now;
        write(jkBuildCmd(0x97)).catch(()=>{});
      }
    }, JK_WATCHDOG_TICK_MS);
  }
  async function stop(){
    stopped = true;
    if (watchdog){ clearInterval(watchdog); watchdog = null; }
    cancelWaiters();
    logbookWaiter = null;
    chr.removeEventListener('characteristicvaluechanged', onNotify);
    if (server.connected){ try{ await chr.stopNotifications(); }catch{} }
  }
  /* Event log stored in the BMS (command 0xA1 → frame 0x05), with one retry if the first packet drops. */
  async function readLogbook(){
    let retryTimer = null;
    try{
      return await withTimeout(new Promise(resolve => {
        logbookWaiter = resolve;
        write(jkBuildCmd(0xA1)).catch(()=>{});
        retryTimer = setTimeout(()=>{
          if (logbookWaiter && server.connected) write(jkBuildCmd(0xA1)).catch(()=>{});
        }, 2000);
      }), 6000, 'No answer from the BMS');
    }finally{
      if (retryTimer) clearTimeout(retryTimer);
      logbookWaiter = null;
    }
  }
  return { kind:'JK', start, stop, readLogbook };
}

export async function makeJbd(server, onData, onRaw, preSvc){
  const svc = preSvc || await server.getPrimaryService(UUID.JBD_SVC);
  const chrN = await svc.getCharacteristic(UUID.JBD_NOTIFY);
  const chrC = await svc.getCharacteristic(UUID.JBD_CTRL);
  const write = makeWriter(chrC);
  let poll = null, tick = 0, paused = false, countersWaiter = null, regWaiter = null;
  const framer = makeJbdFramer(frame=>{
    onRaw?.(frame);
    const p = parseJbdFrame(frame);
    if (p && ('jbdCounters' in p || 'jbdCountersError' in p)){ countersWaiter?.(p); countersWaiter = null; return; }
    if (p && 'jbdReg' in p){ if (regWaiter?.reg === p.jbdReg){ regWaiter.resolve(p.data); regWaiter = null; } return; }
    if (p) onData(p);
  });
  function onNotify(ev){
    const view = ev.target.value;
    framer(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
  }
  async function start(){
    chrN.addEventListener('characteristicvaluechanged', onNotify);
    await chrN.startNotifications();
    await write(jbdBuildRead(0x05)).catch(()=>{});
    await write(jbdBuildRead(0x03));
    await write(jbdBuildRead(0x04));
    // why: один таймер с чередованием 0x03/0x04 — запросы не наслаиваются
    poll = setInterval(()=>{
      if (!server.connected || paused) return;
      write(jbdBuildRead(tick++ % 2 ? 0x04 : 0x03)).catch(()=>{});
    }, JBD_POLL_MS);
  }
  async function stop(){
    if (poll){ clearInterval(poll); poll = null; }
    chrN.removeEventListener('characteristicvaluechanged', onNotify);
    if (server.connected){ try{ await chrN.stopNotifications(); }catch{} }
  }
  function requestCounters(ms){
    return withTimeout(new Promise(resolve => { countersWaiter = resolve; write(jbdBuildRead(0xAA)).catch(()=>{}); }), ms, 'No answer from the BMS')
      .catch(() => null).finally(() => { countersWaiter = null; });
  }
  function requestReg(reg, ms){
    return withTimeout(new Promise(resolve => { regWaiter = { reg, resolve }; write(jbdBuildRead(reg)).catch(()=>{}); }), ms, 'No answer from the BMS')
      .catch(() => null).finally(() => { regWaiter = null; });
  }
  /* Factory mode: enter (0x5678 → reg 0x00), run fn, leave without saving (0x0000 → reg 0x01),
     so no setting is changed. Polling pauses meanwhile; one such read at a time. */
  let exclusive = Promise.resolve();
  function withPolling(fn){
    const run = exclusive.then(async ()=>{ paused = true; try{ return await fn(); } finally{ paused = false; } });
    exclusive = run.catch(()=>{});
    return run;
  }
  async function inFactoryMode(fn){
    await write(jbdBuildWrite(0x00, [0x56, 0x78]));
    await sleep(250);
    try{ return await fn(); }
    finally{ await write(jbdBuildWrite(0x01, [0x00, 0x00])).catch(()=>{}); await sleep(150); }
  }
  /* Protection counters (register 0xAA). Some firmware answers only in factory mode. */
  function readCounters(){
    return withPolling(async ()=>{
      let r = await requestCounters(1500);
      if (!r?.jbdCounters) r = await inFactoryMode(() => requestCounters(2500));
      if (!r?.jbdCounters) throw new Error('No answer from the BMS');
      return r.jbdCounters;
    });
  }
  /* Protection and balancing settings (EEPROM registers), read-only. */
  function readSettings(){
    return withPolling(() => inFactoryMode(async ()=>{
      const regs = {};
      for (const reg of JBD_SETTINGS_REGS){
        const data = await requestReg(reg, 1000);
        if (data) regs[reg] = data;
        else if (!Object.keys(regs).length) break; // why: молчит на первый регистр — не ждём остальные 23 таймаута
      }
      if (!Object.keys(regs).length) throw new Error('No answer from the BMS');
      return decodeJbdSettings(regs);
    }));
  }
  return { kind:'JBD', start, stop, readCounters, readSettings };
}

/* Picks the driver by the services the BMS exposes (probed in parallel to avoid extra GATT round-trips).
   Error carries a code for i18n. onRaw(kind, frame) optionally receives every checksum-valid frame. */
export async function createDriver(server, onData, onRaw){
  const [jbdRes, jkRes] = await Promise.allSettled([
    server.getPrimaryService(UUID.JBD_SVC),
    server.getPrimaryService(UUID.JK_SVC),
  ]);
  if (jbdRes.status === 'fulfilled') return makeJbd(server, onData, onRaw && (f => onRaw('JBD', f)), jbdRes.value);
  if (jkRes.status === 'fulfilled') return makeJk(server, onData, onRaw && (f => onRaw('JK', f)), jkRes.value);
  const err = new Error('No supported services found');
  err.code = 'noServices';
  throw err;
}

/* Remembered devices may need an advertisement before gatt.connect() succeeds. */
export async function waitForAdvertisement(device, ms){
  if (typeof device.watchAdvertisements !== 'function') return;
  const ac = new AbortController();
  try{
    await withTimeout(new Promise((resolve, reject)=>{
      device.addEventListener('advertisementreceived', resolve, {once:true});
      device.watchAdvertisements({signal: ac.signal}).catch(reject);
    }), ms, 'no advertisement');
  }catch{ /* best effort */ }
  finally{ ac.abort(); }
}
