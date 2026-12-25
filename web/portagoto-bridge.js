/* portagoto-bridge.js - AstroHopper에 붙이는 Porta II GoTo 연동 패널
 * AstroHopper (C) Artyom Beilis, GPLv3. 이 파일도 GPLv3로 배포합니다.
 * AstroHopper의 전역 변수(allstars, global_target_index, gdata)와 selectAlign()을 사용합니다. */
(function () {
'use strict';
const { GotoController, precess } = PortaCore;     // goto-core.js
const SVC = 0xffe0, CHR = 0xffe1;              // HM-10 계열(CC2541)의 투명 통신 서비스
const NAMES = ['HM', 'BT05', 'BT-05', 'MLT', 'AT-09', 'JDY', 'CC41', 'DSD'];
const ERR = {
  NOT_READY: '우노의 응답이 없습니다. 연결과 배선을 확인하세요', NO_ALIGN: '먼저 별 하나로 정렬하세요',
  ALT_LIMIT: '고도 제한(5~85°) 밖입니다', AZ_LIMIT: '방위 회전 제한(±270°)에 닿았습니다',
  NEAR_SUN: '태양과 너무 가까워 중단했습니다',
  BAD_STAR: '이 별로는 정렬할 수 없습니다 (이미 맞춘 별과 20° 이상 떨어져 있는지, 별 이름이 맞는지 확인하세요)',
  ESTOP: '비상정지 버튼이 눌렸습니다. 확인 후 [정지]를 누르면 풀립니다', BUSY: '이동 중입니다',
  RESET: '우노 전원이 꺼졌다 켜졌습니다. 첫 별부터 다시 정렬하세요', RESUMED: '이전 정렬을 이어서 사용합니다', ARRIVED: '도착했습니다. 추적 중입니다'
};
const STATE = { IDLE: '정지', SLEW: '이동 중', TRACK: '추적 중' };

// AstroHopper의 별 목록과 행성 계산은 모두 J2000 좌표이므로 여기서 현재 시점으로 바꿈
function coords(obj) {
  const p = obj.t === 'P' ? getSolarSystemObject(obj.name) : obj;
  return precess(p.RA, p.DE, Date.now());
}
function selected() {
  const o = global_target_index >= 0 ? allstars[global_target_index] : null;
  return o && o.t !== 'Ca' ? o : null;
}

// ---- BLE ----
let dev = null, chr = null, buf = '', queue = [], sending = false;
const enc = new TextEncoder(), dec = new TextDecoder(), wait = ms => new Promise(r => setTimeout(r, ms));
const store = {
  get: () => localStorage.getItem('portagoto'),
  set: s => { try { localStorage.setItem('portagoto', s); } catch (e) { /* 저장 공간 없음: 새로고침 때만 다시 정렬 */ } }
};
const ctl = new GotoController({ send, store, clock: () => Date.now() / 1000, event: e => { msg(ERR[e] || e); draw(); } });

// 우노의 수신 버퍼(64바이트)와 모듈 속도(9600 baud)에 맞춰 20바이트씩 간격을 두고 보냄
function send(line) {
  if (!chr) return;
  const op = line[0];
  if (op === 'X') queue = [];                            // 정지는 앞에 쌓인 명령보다 먼저
  else if (op === 'P' || op === 'M') queue = queue.filter(q => q[0] !== op);   // 오래된 목표는 버림
  queue.push(line);
  if (!sending) pump();
}
async function pump() {
  sending = true;
  try {
    while (queue.length && chr) {
      const b = enc.encode(queue.shift() + '\n');
      for (let i = 0; i < b.length; i += 20) {
        const part = b.slice(i, i + 20);
        if (chr.properties.writeWithoutResponse) await chr.writeValueWithoutResponse(part);
        else await chr.writeValueWithResponse(part);
        await wait(25);
      }
    }
  } catch (e) { msg('전송 실패: ' + e.message); }
  sending = false;
}
function onData(ev) {
  buf += dec.decode(ev.target.value);
  let i;
  while ((i = buf.indexOf('\n')) >= 0) { ctl.onLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
  if (buf.length > 200) buf = '';
  draw();
}
function draw() {
  if (!chr) return;
  let t = (ctl.st && ctl.st.st === 'E' ? '비상정지' : STATE[ctl.state]) + ' · 정렬 ' + ctl.model.stars + '별';
  const p = ctl.pointing(), e = ctl.errorArcmin();
  if (ctl.st && !p) t += ' · 스텝 ' + ctl.st.az + ', ' + ctl.st.alt;      // 백래시를 잴 때 읽는 값
  if (p) t += ' · 방위 ' + p.az.toFixed(1) + '° 고도 ' + p.alt.toFixed(1) + '°';
  if (e !== null) t += ' · 오차 ' + e.toFixed(1) + '′';
  ui.st.textContent = t;
}
function locationKnown() { return !/^\s*Unknown/.test(document.getElementById('lat').textContent); }
function setSite() { if (locationKnown()) ctl.site = { lat: gdata.lat, lon: gdata.lon }; }
let lock = null;
async function keepAwake() {                             // 화면이 꺼지면 추적 갱신이 멈추므로 켜 둠
  try { if (navigator.wakeLock && !document.hidden) lock = await navigator.wakeLock.request('screen'); } catch (e) { /* 절전 모드 등 */ }
}

async function connect() {
  if (!navigator.bluetooth) { msg('이 브라우저는 Web Bluetooth를 지원하지 않습니다. 안드로이드는 Chrome, 아이폰은 Bluefy 앱을 쓰세요'); return; }
  try {
    if (dev && dev.gatt.connected) { dev.gatt.disconnect(); return; }
    dev = await navigator.bluetooth.requestDevice({ filters: [{ services: [SVC] }, ...NAMES.map(n => ({ namePrefix: n }))], optionalServices: [SVC] });
    dev.addEventListener('gattserverdisconnected', () => { chr = null; queue = []; ui.con.textContent = '연결'; ui.st.textContent = '연결 끊김'; });
    const svc = await (await dev.gatt.connect()).getPrimaryService(SVC);
    const c = await svc.getCharacteristic(CHR);
    buf = ''; queue = [];
    c.addEventListener('characteristicvaluechanged', onData);
    await c.startNotifications();
    chr = c;
    ui.con.textContent = '끊기';
    msg('연결됨');
    setSite();
    ctl.connected();
    keepAwake();
  } catch (e) { msg('연결 실패: ' + e.message); }
}

// ---- 동작 ----
function act(cmd, obj) {
  if (!chr) return msg('먼저 연결을 누르세요');
  if (!obj) return msg('지도에서 천체를 먼저 선택하세요');
  if (!locationKnown()) return msg('위치를 모릅니다. 설정(⚙)에서 GPS를 허용하거나 위도·경도를 입력하세요');
  setSite();
  const c = coords(obj), err = cmd === 'go' ? ctl.goTo(c) : ctl.align(cmd, c);
  if (err) msg(ERR[err] || err);
  else msg(({ go: 'GoTo: ', first: '첫 별 정렬 완료: ', add: '별 추가 완료: ', sync: '동기화 완료: ' })[cmd] + (obj.name || '이름 없는 별'));
  draw();
}
// AstroHopper의 Align이 끝나면 마운트도 같은 별에 맞춤
const origAlign = window.selectAlign;
window.selectAlign = function (index) {
  origAlign(index);
  if (chr) act(ctl.model.stars ? 'sync' : 'first', allstars[index]);
};

setInterval(() => { if (chr) ctl.tick(); }, 100);

// ---- 화면 ----
const ui = {};
const box = document.createElement('div');
box.style.cssText = 'position:absolute;left:0;right:0;bottom:7%;z-index:1;margin:auto;width:92%;max-width:30em;' +
  'background:rgba(0,0,0,.8);border:1px solid #a00;color:#f55;font:14px sans-serif;padding:6px;box-sizing:border-box;touch-action:manipulation';
const row = () => { const d = document.createElement('div'); d.style.cssText = 'display:flex;gap:4px;margin-top:4px'; box.appendChild(d); return d; };
const btn = (parent, text, fn) => {
  const b = document.createElement('button');
  b.textContent = text;
  b.style.cssText = 'flex:1;min-height:40px;background:#200;color:#f66;border:1px solid #a00;font-size:14px;user-select:none;-webkit-user-select:none';
  if (fn) b.addEventListener('click', fn);
  parent.appendChild(b); return b;
};
// 패널을 눌러도 뒤의 지도가 선택되거나 움직이지 않게 함
['click', 'touchstart', 'touchend', 'touchmove', 'touchcancel'].forEach(n => box.addEventListener(n, e => e.stopPropagation()));
ui.st = document.createElement('div'); ui.st.textContent = 'Porta GoTo · 연결 안 됨'; box.appendChild(ui.st);
ui.msg = document.createElement('div'); ui.msg.style.color = '#f99'; box.appendChild(ui.msg);
function msg(t) { ui.msg.textContent = t; }

const r1 = row();
ui.con = btn(r1, '연결', connect);
btn(r1, '첫 별', () => act('first', selected()));
btn(r1, '별 추가', () => act('add', selected()));
btn(r1, '동기화', () => act('sync', selected()));
const r2 = row();
ui.go = btn(r2, 'GoTo', () => act('go', selected())); ui.go.style.fontWeight = 'bold';
ui.stop = btn(r2, '정지', () => { if (chr) ctl.stop(); msg('정지'); draw(); }); ui.stop.style.background = '#600';
const r3 = row();
[['←', -1, 0], ['→', 1, 0], ['↑', 0, 1], ['↓', 0, -1]].forEach(([t, a, b]) => {
  const k = btn(r3, t);
  k.style.touchAction = 'none';
  k.addEventListener('contextmenu', e => e.preventDefault());
  k.addEventListener('pointerdown', e => { e.preventDefault(); if (chr) ctl.jog(a * ui.rate.value, b * ui.rate.value); });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach(n => k.addEventListener(n, () => ctl.jogEnd()));
});
ui.rate = document.createElement('select');
ui.rate.style.cssText = 'flex:1;background:#200;color:#f66;border:1px solid #a00';
[['미세', 0.02], ['느림', 0.1], ['보통', 0.4], ['빠름', 1.5]].forEach(([t, v]) => {
  const o = document.createElement('option'); o.textContent = t; o.value = v; ui.rate.appendChild(o);
});
ui.rate.value = '0.1';
r3.appendChild(ui.rate);
document.body.appendChild(box);
document.addEventListener('visibilitychange', () => { if (document.hidden) ctl.jogEnd(); else if (chr) keepAwake(); });
window.portaGoTo = { coords, act, ctl };
})();
