// 边缘防护演练调度引擎。
//
// 模型要点：
// - 时间按固定窗长划分为窗口；卫星回程对每个窗口有实际发放上限，上限通知可中途修订。
// - 两处入口共享同一上限；调度层是所有发放的唯一闸门，入口只提出请求。
// - 每个入口的配置按世代（generation）生效：普通份额 + 紧急保留份额。
//   入口可暂停接收新配置、可延迟回执；未确认释放的额度仍视为该入口可发放。
// - 紧急资格 = 站点授权（签约）+ 经过验证的报文身份 + 未到期的告警类别；
//   发送者自带的分类标签只作为申请。
// - 被接纳的紧急报文获得可实际发放的保留容量；同一报文在两入口的重传按同一份交付算一次容量。
// - 空闲普通份额可在同一时间窗借给别处；保留容量不外借。
// - 入口失联时其保留容量按承诺核算（入口只自主发放已保留报文）；
//   恢复后旧窗口用量仅解释历史，不形成新额度。
// - 降额通知不能撤回已用单位；剩余保留无法全部兑现时，先守住实际回程上限，
//   再按站点保护等级、告警截止先后处理可用容量，并标注受影响待发报文与解除安排。

export class Engine {
  constructor({ windowSec, windows, entries, contracts = [], verify }) {
    if (!Number.isInteger(windowSec) || windowSec <= 0) {
      throw new TypeError('windowSec 必须为正整数');
    }
    this.windowSec = windowSec;
    this.baseLimits = windows.slice();
    this.revisions = new Map(); // window -> [{ limit, at, usedAt, generation }]
    this.verify = verify ?? ((msg) => msg.verified === true);
    this.contracts = contracts.map(c => ({ ...c }));
    this.entries = new Map();
    for (const [id, cfg] of Object.entries(entries)) {
      const configured = cfg.ordinary !== undefined;
      this.entries.set(id, {
        id,
        ordinary: cfg.ordinary ?? 0,
        reserve: cfg.reserve ?? 0,
        generation: configured ? (cfg.generation ?? 1) : 0,
        configured,
        paused: false,
        connected: true,
        normalUsed: new Map(),    // window -> units（普通流量发放）
        emergencyUsed: new Map(), // window -> units（紧急保留发放）
        lentOut: new Map(),       // window -> units（本窗借给别处）
        borrowedIn: new Map(),    // window -> units（本窗从别处借入）
        releasedOut: new Map(),   // window -> units（本窗释放回池）
        maxOrdinary: new Map(),   // window -> 本窗内曾生效的最大普通份额（降额不撤回已用）
        backlog: [],              // 失联期间在入口本地暂存的报文
      });
    }
    for (const e of this.entries.values()) e.maxOrdinary.set(0, e.ordinary);
    this.now = 0;
    this.seq = 0;
    this.messages = new Map(); // "站点/报文号" -> 台账记录
    this.rejected = [];        // 被拒绝的副本（身份或内容不符，不占用主键与容量）
    this.loans = [];           // { window, from, to, units, at }
    this.pool = new Map();     // window -> units（本窗释放池）
    this.receiver = [];        // 接收侧交付记录
    this.trace = [];           // 调度与值班员事件流
  }

  // ---------- 基础工具 ----------
  windowOf(t) { return Math.floor(t / this.windowSec); }

  limitAt(w) {
    const revs = this.revisions.get(w);
    if (revs && revs.length > 0) return revs[revs.length - 1].limit;
    return this.baseLimits[w] ?? 0;
  }

  static get(map, w) { return map.get(w) ?? 0; }
  static addTo(map, w, u) { map.set(w, (map.get(w) ?? 0) + u); }

  noteOrdinary(e, w) {
    e.maxOrdinary.set(w, Math.max(e.maxOrdinary.get(w) ?? 0, e.ordinary));
  }

  usedIn(w, entryId) {
    if (entryId !== undefined) {
      const e = this.entries.get(entryId);
      return Engine.get(e.normalUsed, w) + Engine.get(e.emergencyUsed, w);
    }
    let total = 0;
    for (const e of this.entries.values()) {
      total += Engine.get(e.normalUsed, w) + Engine.get(e.emergencyUsed, w);
    }
    return total;
  }

  log(t, kind, detail) { this.trace.push({ at: t, kind, ...detail }); }

  static keyOf(station, id) { return station + '/' + id; }

  activeReservations(entryId) {
    const list = [];
    for (const m of this.messages.values()) {
      if (m.reservation && (entryId === undefined || m.reservation.entry === entryId)) list.push(m);
    }
    return list;
  }

  reservedUnits(entryId) {
    return this.activeReservations(entryId).reduce((s, m) => s + m.reservation.units, 0);
  }

  // 失联入口未兑现的保留容量：调度层须假设它们仍会在时限内发放
  committedDisconnected(w) {
    let total = 0;
    for (const m of this.messages.values()) {
      if (!m.reservation) continue;
      const e = this.entries.get(m.reservation.entry);
      if (!e.connected && this.windowOf(Math.max(m.deadline - 1, 0)) >= w) {
        total += m.reservation.units;
      }
    }
    return total;
  }

  // 发放闸门：已连接入口须为失联入口的保留容量让路；
  // 失联入口自主发放时同样须为其他失联入口的保留容量让路
  gateFor(w, entryId) {
    const e = this.entries.get(entryId);
    let committed = this.committedDisconnected(w);
    if (!e.connected) {
      committed -= this.activeReservations(entryId)
        .filter(m => this.windowOf(Math.max(m.deadline - 1, 0)) >= w)
        .reduce((s, m) => s + m.reservation.units, 0);
    }
    return this.limitAt(w) - committed;
  }

  // ---------- 时间推进 ----------
  advanceTo(t) {
    if (t < this.now) throw new Error('时间不能回退');
    let boundary = (this.windowOf(this.now) + 1) * this.windowSec;
    while (boundary <= t) {
      this.expire(boundary);
      for (const e of this.entries.values()) this.noteOrdinary(e, this.windowOf(boundary));
      this.retryWaiting(boundary);
      boundary += this.windowSec;
    }
    this.now = t;
    this.expire(t);
  }

  expire(t) {
    for (const m of this.messages.values()) {
      if ((m.state === 'waiting' || m.state === 'reserved') && m.deadline <= t) {
        if (m.reservation) {
          this.log(t, '保留解除', {
            message: m.key, entry: m.reservation.entry, units: m.reservation.units,
            reason: '超过截止时刻，保留容量回收',
          });
          m.reservation = null;
        }
        m.state = 'expired';
        this.log(t, '报文过期', { message: m.key, deadline: m.deadline });
      }
    }
  }

  // ---------- 资格与保留 ----------
  // 紧急资格来自站点授权、经过验证的报文身份和未到期的告警类别；
  // 发送者自带的分类标签只能作为申请。
  qualify(msg, entryId, t) {
    return this.contracts.find(c =>
      c.station === msg.station && c.class === msg.class &&
      c.entrypoints.includes(entryId) &&
      c.notBefore <= t && t < c.expires &&
      msg.units <= c.reservedUnits
    ) ?? null;
  }

  tryReserve(m, t) {
    const e = this.entries.get(m.entry);
    if (this.reservedUnits(m.entry) + m.units <= e.reserve) {
      m.reservation = { entry: m.entry, units: m.units, since: t };
      m.state = 'reserved';
      this.log(t, '保留建立', { message: m.key, entry: m.entry, units: m.units, tier: m.tier });
      return true;
    }
    return false;
  }

  // ---------- 提交 ----------
  submit(t, entryId, msg) {
    this.advanceTo(t);
    const e = this.entries.get(entryId);
    if (!e) throw new Error('未知入口 ' + entryId);
    const key = Engine.keyOf(msg.station, msg.id);

    if (!e.connected) {
      // 入口失联：报文只能在入口本地暂存，调度层无法承诺送达
      e.backlog.push({ ...msg, entry: entryId, queuedAt: t });
      this.log(t, '入口失联暂存', { message: key, entry: entryId, units: msg.units, note: '入口失联，无法承诺送达' });
      return { accepted: false, reason: 'entry-offline' };
    }

    if (!this.verify(msg, entryId, t)) {
      // 未能确认身份的同号报文：拒绝，且不挤占有效发送
      this.rejected.push({ key, entry: entryId, at: t, reason: 'rejected_identity', digest: msg.digest });
      this.log(t, '身份未确认', { message: key, entry: entryId, note: '拒绝，不影响同号有效报文' });
      return { accepted: false, reason: 'rejected_identity' };
    }

    const existing = this.messages.get(key);
    if (existing) {
      if (existing.digest !== msg.digest) {
        // 内容不一致的同号报文：拒绝，且不挤占有效发送
        this.rejected.push({ key, entry: entryId, at: t, reason: 'rejected_content', digest: msg.digest });
        this.log(t, '内容不一致', { message: key, entry: entryId, note: '同号报文内容指纹不符，拒绝，不挤占有效发送' });
        return { accepted: false, reason: 'rejected_content' };
      }
      if (existing.state === 'delivered') {
        existing.copies.push({ entry: entryId, at: t, outcome: 'delivered_elsewhere' });
        this.log(t, '重复报文', { message: key, entry: entryId, note: `已在入口 ${existing.deliveredEntry} 交付，容量只算一次` });
        return { accepted: true, reason: 'delivered_elsewhere' };
      }
      if (existing.state === 'expired' || existing.state === 'decommitted') {
        existing.copies.push({ entry: entryId, at: t, outcome: 'duplicate_late' });
        this.log(t, '迟到副本', { message: key, entry: entryId, state: existing.state });
        return { accepted: false, reason: existing.state };
      }
      existing.copies.push({ entry: entryId, at: t, outcome: 'duplicate' });
      this.log(t, '重复报文', { message: key, entry: entryId, note: '两处入口收到同一报文，按同一份交付处理' });
      return { accepted: true, reason: 'duplicate' };
    }

    if (msg.deadline <= t) {
      // 到达时已超过截止时刻（不含端点）：不接纳
      this.log(t, '报文过期', { message: key, entry: entryId, deadline: msg.deadline, note: '到达时已超过截止时刻' });
      return { accepted: false, reason: 'expired' };
    }

    const contract = this.qualify(msg, entryId, t);
    const rec = {
      key, station: msg.station, id: msg.id, className: msg.class,
      digest: msg.digest, units: msg.units, deadline: msg.deadline,
      qualified: contract !== null, tier: contract ? contract.tier : null,
      contract: contract ? contract.id : null,
      entry: entryId, state: 'waiting', reservation: null,
      copies: [{ entry: entryId, at: t, outcome: 'admitted' }],
      grantedWindow: null, grantedAt: null, deliveredEntry: null, autonomous: false,
      seq: this.seq++,
    };
    this.messages.set(key, rec);
    if (rec.qualified) {
      this.log(t, '紧急报文接纳', { message: key, entry: entryId, units: rec.units, tier: rec.tier, contract: rec.contract, deadline: rec.deadline });
      this.tryReserve(rec, t);
      if (rec.reservation) this.tryGrantEmergency(rec, t);
    } else {
      this.log(t, '普通报文接纳', { message: key, entry: entryId, units: rec.units, note: '发送者分类标签仅作申请，按普通流量排队' });
      this.tryGrantNormal(rec, t);
    }
    return { accepted: true, reason: rec.state };
  }

  // ---------- 发放 ----------
  tryGrantEmergency(m, t) {
    if (!m.reservation) return false;
    const w = this.windowOf(t);
    if (m.deadline <= t) return false;
    const entryId = m.reservation.entry;
    const e = this.entries.get(entryId);
    const gate = this.gateFor(w, entryId);
    if (this.usedIn(w) + m.reservation.units > gate) return false;
    const units = m.reservation.units;
    m.reservation = null;
    Engine.addTo(e.emergencyUsed, w, units);
    this.deliver(m, t, w, entryId, !e.connected);
    return true;
  }

  tryGrantNormal(m, t) {
    const w = this.windowOf(t);
    if (m.deadline <= t) return false;
    const e = this.entries.get(m.entry);
    if (!e.connected) return false;
    const gate = this.gateFor(w, m.entry);
    if (this.usedIn(w) + m.units > gate) return false;

    const own = Math.max(0, e.ordinary
      - Engine.get(e.lentOut, w) - Engine.get(e.releasedOut, w)
      - Engine.get(e.normalUsed, w) + Engine.get(e.borrowedIn, w));
    let need = m.units - own;
    const plan = [];
    if (need > 0) {
      // 先动用本窗释放池，再向其他入口借空闲普通份额（按已确认的配置核算）
      const pooled = Math.min(need, Engine.get(this.pool, w));
      if (pooled > 0) { plan.push({ from: null, units: pooled }); need -= pooled; }
      for (const f of this.entries.values()) {
        if (need === 0) break;
        if (f.id === m.entry || !f.connected) continue;
        const idle = f.ordinary
          - Engine.get(f.lentOut, w) - Engine.get(f.releasedOut, w)
          - Engine.get(f.normalUsed, w);
        if (idle <= 0) continue;
        const take = Math.min(idle, need);
        plan.push({ from: f.id, units: take });
        need -= take;
      }
      if (need > 0) return false; // 本窗口凑不齐，等待下一窗口
    }
    for (const b of plan) {
      if (b.from === null) {
        Engine.addTo(this.pool, w, -b.units);
        this.log(t, '释放池借用', { message: m.key, entry: m.entry, window: w, units: b.units });
      } else {
        const f = this.entries.get(b.from);
        Engine.addTo(f.lentOut, w, b.units);
        Engine.addTo(e.borrowedIn, w, b.units);
        this.loans.push({ window: w, from: b.from, to: m.entry, units: b.units, at: t });
        this.log(t, '份额借出', { from: b.from, to: m.entry, window: w, units: b.units, message: m.key });
      }
    }
    Engine.addTo(e.normalUsed, w, m.units);
    this.deliver(m, t, w, m.entry, false);
    return true;
  }

  deliver(m, t, w, entryId, autonomous) {
    m.state = 'delivered';
    m.grantedWindow = w;
    m.grantedAt = t;
    m.deliveredEntry = entryId;
    m.autonomous = autonomous;
    for (const c of m.copies) {
      if (c.entry !== entryId && c.outcome === 'duplicate') c.outcome = 'delivered_elsewhere';
    }
    this.receiver.push({
      at: t, window: w, entry: entryId, station: m.station, id: m.id,
      className: m.className, units: m.units, autonomous,
    });
    this.log(t, autonomous ? '自主发放交付（失联）' : '发放交付', {
      message: m.key, entry: entryId, window: w, units: m.units,
    });
  }

  retryWaiting(t) {
    const pending = [...this.messages.values()].filter(m => m.state === 'waiting' || m.state === 'reserved');
    // 紧急报文：先按保护等级（tier 小者优先）、再按告警截止先后补保留并尝试发放
    const emergency = pending.filter(m => m.qualified)
      .sort((a, b) => (a.tier - b.tier) || (a.deadline - b.deadline) || (a.seq - b.seq));
    const normal = pending.filter(m => !m.qualified).sort((a, b) => a.seq - b.seq);
    for (const m of emergency) {
      if (m.deadline <= t) continue;
      if (!m.reservation) this.tryReserve(m, t);
      if (m.reservation) this.tryGrantEmergency(m, t);
    }
    for (const m of normal) {
      if (m.deadline <= t) continue;
      this.tryGrantNormal(m, t);
    }
  }

  // ---------- 控制事件 ----------
  applied(t, entryId, { generation, value }) {
    this.advanceTo(t);
    const e = this.entries.get(entryId);
    if (e.configured && generation <= e.generation) {
      this.log(t, '旧版回执', {
        entry: entryId, generation,
        note: `与回程调整交错到达的延迟回执；入口仍按 gen${e.generation} 发放，未确认释放的额度继续视为可发放`,
      });
      return;
    }
    if (e.paused) {
      this.log(t, '异常回执', { entry: entryId, generation, note: '暂停接收配置期间不应应用新世代，按异常记录，不生效' });
      return;
    }
    e.generation = generation;
    e.ordinary = value.ordinary;
    e.reserve = value.reserve;
    e.configured = true;
    this.noteOrdinary(e, this.windowOf(t));
    this.log(t, '配置回执', { entry: entryId, generation, ordinary: value.ordinary, reserve: value.reserve });
    this.retryWaiting(t);
  }

  pauseEntry(t, entryId) {
    this.advanceTo(t);
    const e = this.entries.get(entryId);
    e.paused = true;
    this.log(t, '暂停接收配置', { entry: entryId, generation: e.generation });
  }

  resumeEntry(t, entryId) {
    this.advanceTo(t);
    const e = this.entries.get(entryId);
    e.paused = false;
    this.log(t, '恢复接收配置', { entry: entryId, generation: e.generation });
  }

  capacityNotice(t, { window: w, limit, generation }) {
    this.advanceTo(t);
    const current = this.windowOf(t);
    if (w < current) {
      this.log(t, '回程通知忽略', { window: w, note: '窗口已过去，不能改写历史' });
      return;
    }
    const old = this.limitAt(w);
    const used = this.usedIn(w);
    const revs = this.revisions.get(w) ?? [];
    revs.push({ limit, at: t, usedAt: used, generation });
    this.revisions.set(w, revs);
    const note = used > limit
      ? `已用 ${used} 超出新上限，降额不能撤回已用单位，本窗剩余 0`
      : `已用 ${used}，本窗剩余 ${limit - used}`;
    this.log(t, '回程上限调整', { window: w, from: old, to: limit, generation, note });
    this.triage(t);
    this.reportCannotPromise(t);
    this.retryWaiting(t);
  }

  // 降额分诊：优先守住实际回程上限，再按站点保护等级、告警截止先后处理可用容量；
  // 无法兑现的保留解除并标注受影响待发报文，已发报文保留交付事实。
  triage(t) {
    const current = this.windowOf(t);
    const reserved = this.activeReservations();
    if (reserved.length === 0) return;
    const lastWindowOf = m => this.windowOf(Math.max(m.deadline - 1, 0));
    const maxWindow = Math.max(...reserved.map(lastWindowOf));
    for (let w = current; w <= maxWindow; w++) {
      // 失联入口的保留容量按承诺核算（上方已预扣），不参与下方的竞争解除
      let capacity = this.limitAt(w) - this.usedIn(w) - this.committedDisconnected(w);
      if (capacity < 0) capacity = 0;
      // 每个保留按其最后可兑现窗口核算
      const due = reserved
        .filter(m => m.reservation && lastWindowOf(m) === w
          && this.entries.get(m.reservation.entry).connected)
        .sort((a, b) => (a.tier - b.tier) || (a.deadline - b.deadline) || (a.seq - b.seq));
      for (const m of due) {
        if (m.reservation.units <= capacity) {
          capacity -= m.reservation.units;
        } else {
          const { units, entry } = m.reservation;
          m.reservation = null;
          m.state = 'decommitted';
          this.log(t, '保留解除', {
            message: m.key, entry, units, window: w, tier: m.tier,
            reason: `窗口 ${w} 可用保留不足，按保护等级与告警截止先后解除`,
            note: '受影响待发报文已标注；已发报文保留交付事实',
          });
        }
      }
    }
  }

  // 值班员视图：当前无法承诺送达的积压报文
  reportCannotPromise(t) {
    const w = this.windowOf(t);
    const list = [];
    for (const m of this.messages.values()) {
      if (m.state !== 'waiting') continue; // 只统计无保留的等待报文
      const e = this.entries.get(m.entry);
      if (!e.connected) {
        list.push({ message: m.key, entry: m.entry, reason: '入口失联' });
        continue;
      }
      const lastW = this.windowOf(Math.max(m.deadline - 1, 0));
      let available = 0;
      for (let k = w; k <= lastW; k++) {
        available += Math.max(0, this.gateFor(k, m.entry) - this.usedIn(k));
      }
      if (available < m.units) {
        list.push({ message: m.key, entry: m.entry, reason: '截止前可用容量不足' });
      }
    }
    if (list.length > 0) this.log(t, '无法承诺送达', { list });
    return list;
  }

  usageReport(t, entryId, { window, units }) {
    this.advanceTo(t);
    const ledger = this.usedIn(window, entryId);
    const current = this.windowOf(t);
    this.log(t, '历史用量回报', {
      entry: entryId, window, reported: units, ledger,
      note: window < current
        ? '旧窗口用量仅用于解释历史，不形成当前窗口的新额度'
        : '回报的不是旧窗口，按异常记录',
    });
  }

  released(t, entryId, { window, units }) {
    this.advanceTo(t);
    const current = this.windowOf(t);
    if (window < current) {
      this.log(t, '解除安排', { entry: entryId, window, units, note: '释放的是旧窗口额度，仅解释历史，不改动当前账目' });
      return;
    }
    const e = this.entries.get(entryId);
    Engine.addTo(e.releasedOut, window, units);
    Engine.addTo(this.pool, window, units);
    this.log(t, '解除安排', { entry: entryId, window, units, note: '额度释放回池，可在本窗口借给别处' });
    this.retryWaiting(t);
  }

  disconnect(t, entryId) {
    this.advanceTo(t);
    const e = this.entries.get(entryId);
    e.connected = false;
    this.log(t, '入口失联', {
      entry: entryId,
      note: '已保留容量按承诺核算，入口仅自主发放已保留报文；无保留的积压报文无法承诺',
    });
    this.reportCannotPromise(t);
  }

  reconnect(t, entryId) {
    this.advanceTo(t);
    const e = this.entries.get(entryId);
    e.connected = true;
    this.log(t, '入口恢复', { entry: entryId, note: '旧窗口用量仅解释历史；恢复后按当前配置发放' });
    // 失联期间暂存的报文随恢复重新进入调度
    const backlog = e.backlog.splice(0);
    for (const msg of backlog) {
      this.log(t, '暂存报文补交', { message: Engine.keyOf(msg.station, msg.id), entry: entryId, queuedAt: msg.queuedAt });
      this.submit(t, entryId, msg);
    }
    this.retryWaiting(t);
  }

  // ---------- 查询 ----------
  messageStatus(station, id) {
    const key = Engine.keyOf(station, id);
    const m = this.messages.get(key);
    if (!m) {
      const attempts = this.rejected.filter(r => r.key === key);
      return attempts.length > 0 ? { key, state: 'rejected', attempts } : null;
    }
    return {
      key: m.key, state: m.state, qualified: m.qualified, tier: m.tier,
      units: m.units, deadline: m.deadline,
      grantedWindow: m.grantedWindow, grantedAt: m.grantedAt,
      deliveredEntry: m.deliveredEntry, autonomous: m.autonomous,
      reservation: m.reservation ? { ...m.reservation } : null,
      copies: m.copies.map(c => ({ ...c })),
    };
  }

  stationStatus() {
    const byStation = new Map();
    for (const r of this.receiver) {
      if (!byStation.has(r.station)) byStation.set(r.station, []);
      byStation.get(r.station).push({ ...r });
    }
    const pending = {};
    for (const m of this.messages.values()) {
      if (m.state === 'waiting' || m.state === 'reserved') {
        pending[m.station] = (pending[m.station] ?? 0) + 1;
      }
    }
    return { delivered: Object.fromEntries(byStation), pending };
  }

  // ---------- 不变量 ----------
  checkInvariants() {
    const violations = [];
    const maxW = Math.max(this.baseLimits.length - 1, this.windowOf(this.now));
    for (let w = 0; w <= maxW; w++) {
      const used = this.usedIn(w);
      const limit = this.limitAt(w);
      if (used <= limit) continue;
      // 降额不能撤回已用单位：超出部分须全部来自降额生效之前
      const revs = this.revisions.get(w) ?? [];
      const last = revs[revs.length - 1];
      if (!last || used > last.usedAt) {
        violations.push(`窗口 ${w} 累计发放 ${used} 超出实际回程上限 ${limit}`);
      }
    }
    for (const m of this.messages.values()) {
      if (m.state === 'delivered') {
        if (m.grantedAt >= m.deadline) violations.push(`${m.key} 在截止时刻之后发放`);
        const deliveries = this.receiver.filter(r => r.station === m.station && r.id === m.id);
        if (deliveries.length !== 1) violations.push(`${m.key} 交付 ${deliveries.length} 次，应按同一份交付算一次容量`);
      }
      if ((m.state === 'waiting' || m.state === 'reserved') && m.deadline <= this.now) {
        violations.push(`${m.key} 已过截止仍未标记过期`);
      }
    }
    for (const [id, e] of this.entries) {
      if (this.reservedUnits(id) > e.reserve) {
        violations.push(`入口 ${id} 保留总量 ${this.reservedUnits(id)} 超出保留份额 ${e.reserve}`);
      }
      const windows = new Set([
        ...e.normalUsed.keys(), ...e.lentOut.keys(),
        ...e.releasedOut.keys(), ...e.borrowedIn.keys(),
      ]);
      for (const w of windows) {
        const committed = Engine.get(e.normalUsed, w) + Engine.get(e.lentOut, w) + Engine.get(e.releasedOut, w);
        // 窗内中途降额不撤回已用单位：按本窗曾生效的最大普通份额核算
        const ceiling = (e.maxOrdinary.get(w) ?? e.ordinary) + Engine.get(e.borrowedIn, w);
        if (committed > ceiling) {
          violations.push(`入口 ${id} 窗口 ${w} 普通份额超借：占用 ${committed} 超出窗内上限 ${ceiling}`);
        }
      }
    }
    return violations;
  }
}
