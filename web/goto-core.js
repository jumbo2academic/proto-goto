/* goto-core.js - Porta II GoTo의 좌표 계산과 제어 (화면, 블루투스와 무관. Node에서도 실행됨). GPLv3
 *
 * 각도는 도(deg). 방위각은 북=0, 동=90. 벡터는 [북, 동, 천정].
 *   raw   : 우노 전원을 켠 뒤 축이 돈 각도 (우노가 보고한 스텝 수 / 1도당 스텝)
 *   mount : raw + offset = 마운트 좌표계의 방위각/고도
 *   R     : 지평좌표 벡터 -> 마운트 좌표 벡터 회전행렬 (삼각대 기울기 보정) */
(function (root, make) {
  if (typeof module === 'object' && module.exports) module.exports = make();
  else root.PortaCore = make();
})(typeof self !== 'undefined' ? self : this, function () {
'use strict';
const D2R = Math.PI / 180, R2D = 180 / Math.PI;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const wrap360 = a => ((a % 360) + 360) % 360;
const wrap180 = a => wrap360(a + 180) - 180;
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const sepDeg = (a, b) => { const c = cross(a, b); return Math.atan2(Math.sqrt(dot(c, c)), dot(a, b)) * R2D; };
const mul = (M, v) => M.map(r => dot(r, v));
const mulT = (M, v) => [0, 1, 2].map(j => M[0][j] * v[0] + M[1][j] * v[1] + M[2][j] * v[2]);
const identity = () => [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const toVec = p => { const a = p.az * D2R, h = p.alt * D2R; return [Math.cos(h) * Math.cos(a), Math.cos(h) * Math.sin(a), Math.sin(h)]; };
const toAzAlt = v => ({ az: wrap360(Math.atan2(v[1], v[0]) * R2D), alt: Math.atan2(v[2], Math.hypot(v[0], v[1])) * R2D });

// ---------- 천문 계산 (시각 t는 유닉스 초, 경도는 동경이 +) ----------
function precess(raDeg, deDeg, ms) {          // J2000 -> 현재 시점 (IAU 1976)
  const T = (ms / 86400000 + 2440587.5 - 2451545.0) / 36525, s = D2R / 3600;
  const zeta = (2306.2181 * T + 0.30188 * T * T + 0.017998 * T * T * T) * s;
  const z = (2306.2181 * T + 1.09468 * T * T + 0.018203 * T * T * T) * s;
  const th = (2004.3109 * T - 0.42665 * T * T - 0.041833 * T * T * T) * s;
  const a = raDeg * D2R + zeta, d = deDeg * D2R;
  const A = Math.cos(d) * Math.sin(a);
  const B = Math.cos(th) * Math.cos(d) * Math.cos(a) - Math.sin(th) * Math.sin(d);
  const C = Math.sin(th) * Math.cos(d) * Math.cos(a) + Math.cos(th) * Math.sin(d);
  return { ra: wrap360((Math.atan2(A, B) + z) * R2D), dec: Math.asin(clamp(C, -1, 1)) * R2D };
}
function gmstDeg(t) {
  const d = t / 86400 + 2440587.5 - 2451545.0, T = d / 36525;
  return wrap360(280.46061837 + 360.98564736629 * d + 0.000387933 * T * T);
}
// 대기 굴절(Saemundsson): 실제 고도 -> 겉보기 고도에 더할 값
const refractionDeg = alt => alt < -1 ? 0 : 1.02 / Math.tan((alt + 10.3 / (alt + 5.11)) * D2R) / 60;
function skyToHoriz(ra, dec, t, site, refract = true) {
  const H = (gmstDeg(t) + site.lon - ra) * D2R, d = dec * D2R, f = site.lat * D2R;
  const v = [Math.sin(d) * Math.cos(f) - Math.cos(d) * Math.cos(H) * Math.sin(f), -Math.cos(d) * Math.sin(H),
    Math.sin(d) * Math.sin(f) + Math.cos(d) * Math.cos(H) * Math.cos(f)];
  if (!refract) return v;
  const p = toAzAlt(v);
  p.alt += refractionDeg(p.alt);
  return toVec(p);
}
function sunRaDec(t) {                        // 약 0.01도. 안전장치에만 사용
  const d = t / 86400 + 2440587.5 - 2451545.0;
  const g = (357.529 + 0.98560028 * d) * D2R, q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * D2R, e = (23.439 - 3.6e-7 * d) * D2R;
  return { ra: wrap360(Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L)) * R2D), dec: Math.asin(Math.sin(e) * Math.sin(L)) * R2D };
}

// ---------- 정렬 모델: 별 1~6개로 축 offset과 삼각대 기울기를 최소제곱으로 구함 ----------
const MAX_STARS = 6, SIG_STAR = 0.07, SIG_TILT = 1.5;    // 맞춤 오차와 기울기의 예상 크기(deg)
function tiltMat(tx, ty) {                    // 수평축 (x, y, 0) 둘레로 기울이는 회전행렬
  const w = Math.hypot(tx, ty);
  if (w < 1e-9) return identity();
  const x = tx / w, y = ty / w, c = Math.cos(w * D2R), s = Math.sin(w * D2R), k = 1 - c;
  return [[c + k * x * x, k * x * y, s * y], [k * x * y, c + k * y * y, -s * x], [-s * y, s * x, c]];
}
class PointingModel {
  constructor(saved) { Object.assign(this, { R: identity(), azOff: 0, altOff: 0, obs: [] }, saved); }
  get stars() { return this.obs.length; }
  toJSON() { return { R: this.R, azOff: this.azOff, altOff: this.altOff, obs: this.obs }; }
  rawToHoriz(raw) { return mulT(this.R, toVec({ az: raw.az + this.azOff, alt: raw.alt + this.altOff })); }
  horizToMount(h) { return toAzAlt(mul(this.R, h)); }
  sync(h, raw) {                              // 기울기는 두고 offset만 맞춤
    const m = this.horizToMount(h);
    this.azOff = wrap180(m.az - raw.az); this.altOff = m.alt - raw.alt;
  }
  firstStar(h, raw) { this.R = identity(); this.obs = [{ h, raw }]; this.sync(h, raw); }
  addStar(h, raw) {                           // 너무 가깝거나 엉뚱한 별이면 false, 모델은 그대로
    if (!this.obs.some(o => sepDeg(o.h, h) > 20)) return false;
    const old = this.toJSON();
    this.obs = [...this.obs, { h, raw }].slice(-MAX_STARS);
    if (!this.fit()) { Object.assign(this, old); return false; }
    this.sync(h, raw);
    return true;
  }
  residuals(p) {                              // p = [기울기 x, 기울기 y, 방위 offset, 고도 offset]
    const M = tiltMat(p[0], p[1]), r = [];
    for (const { h, raw } of this.obs) {
      const m = toAzAlt(mul(M, h));
      r.push(wrap180(raw.az + p[2] - m.az) * Math.cos(m.alt * D2R) / SIG_STAR, (raw.alt + p[3] - m.alt) / SIG_STAR);
    }
    r.push(p[0] / SIG_TILT, p[1] / SIG_TILT);
    return r;
  }
  fit() {                                     // Gauss-Newton
    const p = [0, 0, this.azOff, this.altOff];
    for (let it = 0; it < 10; it++) {
      const r = this.residuals(p);
      const J = p.map((_, j) => { const q = p.slice(); q[j] += 0.01; return this.residuals(q).map((v, i) => (v - r[i]) / 0.01); });
      const A = J.map(a => [...J.map(b => a.reduce((s, v, i) => s + v * b[i], 0)), -a.reduce((s, v, i) => s + v * r[i], 0)]);
      for (let c = 0; c < 4; c++) {
        let best = c;
        for (let i = c + 1; i < 4; i++) if (Math.abs(A[i][c]) > Math.abs(A[best][c])) best = i;
        if (Math.abs(A[best][c]) < 1e-9) return false;
        [A[c], A[best]] = [A[best], A[c]];
        for (let i = 0; i < 4; i++) if (i !== c) { const f = A[i][c] / A[c][c]; for (let k = c; k < 5; k++) A[i][k] -= f * A[c][k]; }
      }
      for (let j = 0; j < 4; j++) p[j] += A[j][4] / A[j][j];
    }
    const r = this.residuals(p);
    for (let i = 0; i < 2 * this.stars; i++) if (!(Math.abs(r[i]) * SIG_STAR < 0.7)) return false;   // 엉뚱한 별
    if (Math.hypot(p[0], p[1]) > 8) return false;
    this.R = tiltMat(p[0], p[1]); this.azOff = wrap180(p[2]); this.altOff = p[3];
    return true;
  }
}

// ---------- 통신 문장 ----------
const hex2 = x => x.toString(16).toUpperCase().padStart(2, '0');
const checksum = s => { let x = 0; for (let i = 0; i < s.length; i++) x ^= s.charCodeAt(i); return x & 255; };
const frame = s => s + '*' + hex2(checksum(s));
function parse(line) {                        // 검사합이 맞으면 필드 배열, 아니면 null
  const m = /^([^*]*)\*([0-9A-F]{2})\s*$/.exec(line);
  return m && checksum(m[1]) === parseInt(m[2], 16) ? m[1].split(',') : null;
}

// ---------- 제어기 ----------
const LIMITS = { altMin: 5, altMax: 85, azWrap: 270, sunSep: 20 };   // 마운트 고도(deg), 케이블 꼬임, 태양 회피 반경
const NEAR = 0.03, PRE = 0.4;                 // 도착 판정(deg), 백래시를 한쪽으로 모는 접근 거리(deg)

/* send(문장)  : 한 줄을 우노로 보냄 (줄바꿈 제외)
 * clock()     : 지금 시각(유닉스 초)
 * event(종류) : 'ALT_LIMIT' 등 오류나 'ARRIVED', 'RESET', 'RESUMED' 알림
 * store       : {get(), set(문자열)}. 정렬 상태 저장용 (생략 가능) */
class GotoController {
  constructor({ send, clock, event = () => {}, store = null, limits = {} }) {
    Object.assign(this, { sendRaw: send, clock, event, store, lim: { ...LIMITS, ...limits } });
    this.model = new PointingModel();
    this.site = null; this.spd = 0; this.vmax = 2;
    this.state = 'IDLE';                      // IDLE, SLEW, TRACK
    this.target = null; this.tgt = null; this.pre = { az: 0, alt: 0 };
    this.st = null; this.resetNudge = false; this.wantStop = false; this.jogV = null; this.lastP = 0; this.lastJog = 0; this.lastQ = 0;
    this.checkSaved = true;
  }
  send(s) { this.sendRaw(frame(s)); }
  connected() { this.st = null; this.spd = 0; this.checkSaved = true; this.lastQ = this.clock(); this.sendRaw(''); this.send('Q'); }
  ready() { return !!(this.site && this.spd && this.st && this.clock() - this.st.t < 2); }
  raw() { return { az: this.st.az / this.spd, alt: this.st.alt / this.spd }; }

  // ---- 우노가 보낸 한 줄 ----
  onLine(line) {
    const f = parse(line);
    if (!f) return;
    if (f[0] === 'V') { this.spd = +f[2] / 1000; this.vmax = +f[3] / 1000; return; }
    if (f[0] !== 'S' || f.length !== 7) return;
    const prev = this.st, now = this.clock();
    this.st = { az: +f[1], alt: +f[2], nAz: +f[3], nAlt: +f[4], st: f[5], up: +f[6], t: now };
    if (this.checkSaved) { if (!this.spd) return; this.checkSaved = false; this.restore(); }
    else if (prev && this.st.up < prev.up) this.lost();
    if (this.wantStop) { if (this.st.st === 'I') this.wantStop = false; else this.send('X'); }
    if (this.st.st === 'E' && this.state !== 'IDLE') { this.state = 'IDLE'; this.save(); this.event('ESTOP'); }
    if (this.resetNudge && this.lastP && now - this.lastP > 0.15 && !this.st.nAz && !this.st.nAlt) this.resetNudge = false;
    if (this.state === 'SLEW' && !this.resetNudge) this.checkArrival(now);
  }
  checkArrival(now) {
    const e = this.axisError(now);
    if (Math.abs(e.az) < NEAR && Math.abs(e.alt) < NEAR) {
      if (this.pre.az || this.pre.alt) { this.pre = { az: 0, alt: 0 }; this.sendTarget(); }
      else { this.state = 'TRACK'; this.save(); this.event('ARRIVED'); }
    }
    if (this.nearSun(this.model.rawToHoriz(this.raw()), now, this.lim.sunSep / 2)) this.fault('NEAR_SUN');
  }

  // ---- 저장과 복원: 페이지를 새로 열어도 우노 전원이 계속 켜져 있었다면 정렬을 이어 씀 ----
  save() {
    if (!this.store || !this.st) return;
    this.store.set(JSON.stringify({ model: this.model, target: this.target, state: this.state, up: this.st.up, t: this.st.t }));
  }
  restore() {
    if (this.model.stars === 0 && this.store) {
      try {
        const s = JSON.parse(this.store.get());
        if (s && s.model.obs.length) { this.model = new PointingModel(s.model); this.target = s.target; this.state = s.state; this.last = { up: s.up, t: s.t }; }
      } catch (e) { /* 저장된 값 없음 */ }
    }
    if (!this.model.stars) return;
    const gap = this.st.t - this.last.t;      // 우노 시계 오차 2%까지 허용
    if (this.st.up + 5 + 0.02 * gap < this.last.up + gap) { this.lost(); return; }
    if (this.st.st !== 'F' || !this.target || !this.site) this.state = 'IDLE';
    if (this.state !== 'IDLE') {
      const t = this.solve(this.target, this.st.t, this.raw().az, false);
      if (t.err) { this.fault(t.err); return; }
      this.tgt = t;
    }
    this.event('RESUMED');
  }
  lost() { this.model = new PointingModel(); this.state = 'IDLE'; this.target = null; this.save(); this.event('RESET'); }

  // ---- 계산 ----
  nearSun(h, t, sep) { const s = sunRaDec(t), v = skyToHoriz(s.ra, s.dec, t, this.site); return v[2] > -0.02 && sepDeg(h, v) < sep; }
  // 시각 t의 목표 축 각도(raw). from은 가장 가까운 회전 방향을 고르는 기준
  solve(c, t, from, choose) {
    const a = this.model.horizToMount(skyToHoriz(c.ra, c.dec, t, this.site));
    const b = this.model.horizToMount(skyToHoriz(c.ra, c.dec, t + 1, this.site));
    if (a.alt < this.lim.altMin || a.alt > this.lim.altMax) return { err: 'ALT_LIMIT' };
    let az = from + wrap180(a.az - this.model.azOff - from);
    if (choose && Math.abs(az) > this.lim.azWrap) az -= 360 * Math.sign(az);
    if (Math.abs(az) > this.lim.azWrap + 5) return { err: 'AZ_LIMIT' };
    return { az, alt: a.alt - this.model.altOff, vAz: wrap180(b.az - a.az), vAlt: b.alt - a.alt, t };
  }
  axisError(now) {                            // 목표 - 현재 (deg)
    const lead = now - this.tgt.t, r = this.raw();
    return { az: this.tgt.az + this.tgt.vAz * lead + this.pre.az + this.st.nAz / this.spd - r.az,
      alt: this.tgt.alt + this.tgt.vAlt * lead + this.pre.alt + this.st.nAlt / this.spd - r.alt };
  }
  errorArcmin() {
    if (this.state === 'IDLE' || !this.tgt || !this.ready() || this.resetNudge) return null;
    const e = this.axisError(this.st.t), alt = this.raw().alt + this.model.altOff;
    return Math.hypot(e.az * Math.cos(alt * D2R), e.alt) * 60;
  }
  pointing() { return this.ready() && this.model.stars ? toAzAlt(this.model.rawToHoriz(this.raw())) : null; }

  // ---- 명령 (오류 이름을 돌려주고, 성공하면 null) ----
  align(which, c) {                           // which: 'first' 첫 별, 'add' 별 추가, 'sync' 동기화
    if (!this.ready()) return 'NOT_READY';
    const h = skyToHoriz(c.ra, c.dec, this.st.t, this.site), raw = this.raw();
    if (h[2] < 0) return 'BAD_STAR';
    if (which === 'first') this.model.firstStar(h, raw);
    else if (!this.model.stars) return 'NO_ALIGN';
    else if (which === 'add') { if (!this.model.addStar(h, raw)) return 'BAD_STAR'; }
    else this.model.sync(h, raw);
    return this.begin(c, 'TRACK');            // 정렬한 별을 이어서 추적
  }
  goTo(c) {
    if (!this.ready()) return 'NOT_READY';
    if (!this.model.stars) return 'NO_ALIGN';
    const now = this.clock(), t = this.solve(c, now, this.raw().az, true);
    if (t.err) return t.err;
    if (this.nearSun(skyToHoriz(c.ra, c.dec, now, this.site), now, this.lim.sunSep)) return 'NEAR_SUN';
    // 두 축이 동시에 움직이는 경로가 태양 가까이를 지나는지 미리 검사
    const r = this.raw(), dA = t.az - r.az, dB = t.alt - r.alt, T = Math.max(Math.abs(dA), Math.abs(dB)) / this.vmax;
    for (let s = 0; s <= T; s += 1) {
      const p = { az: r.az + clamp(dA, -s * this.vmax, s * this.vmax), alt: r.alt + clamp(dB, -s * this.vmax, s * this.vmax) };
      if (this.nearSun(this.model.rawToHoriz(p), now, this.lim.sunSep / 2)) return 'NEAR_SUN';
    }
    return this.begin(c, 'SLEW');
  }
  begin(c, state) {
    if (this.st.st === 'E') return 'ESTOP';
    const t = this.solve(c, this.clock(), this.raw().az, true);
    if (t.err) { this.stop(); return t.err; }
    this.target = { ra: c.ra, dec: c.dec }; this.tgt = t; this.state = state; this.wantStop = false; this.resetNudge = true;
    // 추적 방향과 같은 쪽에서 접근
    this.pre = state === 'SLEW' ? { az: -Math.sign(t.vAz) * PRE, alt: -Math.sign(t.vAlt) * PRE } : { az: 0, alt: 0 };
    this.sendTarget();
    this.save();
    return null;
  }
  sendTarget() {
    const now = this.clock(), t = this.solve(this.target, now, this.tgt.az, false);
    if (t.err) { this.fault(t.err); return; }
    this.tgt = t; this.lastP = now;
    const k = this.spd;
    this.send(['P', Math.round((t.az + this.pre.az) * k), Math.round((t.alt + this.pre.alt) * k),
      Math.round(t.vAz * k * 1000), Math.round(t.vAlt * k * 1000), this.resetNudge ? 1 : 0].join(','));
  }
  stop() { this.state = 'IDLE'; this.jogV = null; this.wantStop = true; this.send('X'); this.save(); }
  fault(e) { this.stop(); this.event(e); }
  jog(vAz, vAlt) { this.jogV = { az: vAz, alt: vAlt }; this.sendJog(); }    // deg/s
  jogEnd() { if (this.jogV) { this.jogV = null; this.send('M,0,0'); } }
  sendJog() {
    if (!this.spd || !this.st) return;
    let { az, alt } = this.jogV;
    const r = this.raw();
    if (this.model.stars) { const m = r.alt + this.model.altOff; if ((m > this.lim.altMax && alt > 0) || (m < this.lim.altMin && alt < 0)) alt = 0; }
    if ((r.az > this.lim.azWrap && az > 0) || (r.az < -this.lim.azWrap && az < 0)) az = 0;
    this.lastJog = this.clock();
    this.send('M,' + Math.round(az * this.spd) + ',' + Math.round(alt * this.spd));
  }
  test(axis, steps) { if (this.state !== 'IDLE') return 'BUSY'; this.send('J,' + axis + ',' + steps); return null; }

  // 0.1초마다 호출
  tick() {
    const now = this.clock();
    if (!this.spd && now - this.lastQ > 1) { this.lastQ = now; this.send('Q'); }
    if (this.jogV && now - this.lastJog >= 0.25) this.sendJog();
    if (this.state !== 'IDLE' && this.ready() && now - this.lastP >= (this.resetNudge ? 0.4 : 1)) this.sendTarget();
    if (this.st && !this.checkSaved) { this.last = { up: this.st.up, t: this.st.t }; if (this.model.stars && now - (this.lastSave || 0) > 5) { this.lastSave = now; this.save(); } }
  }
}
return { GotoController, PointingModel, precess, skyToHoriz, sunRaDec, toAzAlt, toVec, sepDeg, mul, mulT, wrap180, wrap360, frame, parse, clamp };
});
