import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../src/engine.mjs';
import { contentDigest, issueConnection, makeVerifier, messageSignature } from '../src/identity.mjs';

function makeEngine(overrides = {}) {
  return new Engine({
    windowSec: 10,
    windows: [20, 20, 20],
    entries: {
      west: { ordinary: 6, reserve: 5 },
      east: { ordinary: 6, reserve: 5 },
    },
    contracts: [
      { id: 'c1', station: 'st-a', class: 'water', entrypoints: ['west', 'east'], notBefore: 0, expires: 50, reservedUnits: 5, tier: 1 },
      { id: 'c2', station: 'st-b', class: 'cold', entrypoints: ['east'], notBefore: 0, expires: 12, reservedUnits: 4, tier: 2 },
    ],
    ...overrides,
  });
}

function msg(id, station, className, units, deadline, extra = {}) {
  return { id, station, class: className, units, deadline, digest: id, verified: true, ...extra };
}

test('紧急资格：签约过期或入口不符时，发送者标签只作申请，按普通流量处理', () => {
  const e = makeEngine();
  // st-b 只允许从 east 进入；从 west 提交不具资格
  e.submit(2, 'west', msg('x2', 'st-b', 'cold', 3, 40));
  assert.equal(e.messageStatus('st-b', 'x2').qualified, false);
  // 未过期且入口相符时具备资格
  e.submit(2, 'east', msg('x3', 'st-b', 'cold', 3, 40));
  assert.equal(e.messageStatus('st-b', 'x3').qualified, true);
  // st-b 的 cold 签约 12 秒到期；t=14 提交时类别已过期
  e.submit(14, 'east', msg('x1', 'st-b', 'cold', 3, 40));
  assert.equal(e.messageStatus('st-b', 'x1').qualified, false);
});

test('同号报文：两入口重传按同一份交付算一次容量，身份或内容不符不挤占有效发送', () => {
  const e = makeEngine();
  e.submit(1, 'west', msg('m1', 'st-a', 'water', 4, 30));
  assert.equal(e.messageStatus('st-a', 'm1').state, 'delivered');
  const usedAfterFirst = e.usedIn(0);
  // 另一入口的有效重传：已在另一入口交付
  e.submit(2, 'east', msg('m1', 'st-a', 'water', 4, 30));
  // 身份未确认的同号报文
  e.submit(3, 'east', msg('m1', 'st-a', 'water', 4, 30, { verified: false, digest: 'zz' }));
  // 内容不一致的同号报文
  e.submit(4, 'east', msg('m1', 'st-a', 'water', 4, 30, { digest: 'yy' }));
  const status = e.messageStatus('st-a', 'm1');
  assert.equal(status.state, 'delivered');
  assert.equal(status.deliveredEntry, 'west');
  assert.deepEqual(status.copies.map(c => c.outcome), ['admitted', 'delivered_elsewhere']);
  assert.equal(e.rejected.length, 2);
  assert.deepEqual(e.rejected.map(r => r.reason), ['rejected_identity', 'rejected_content']);
  // 容量只算一次：拒绝与重传都没有改变用量
  assert.equal(e.usedIn(0), usedAfterFirst);
  assert.equal(e.receiver.filter(r => r.station === 'st-a' && r.id === 'm1').length, 1);
});

test('合成连接身份：连接令牌与报文签名都必须通过验证', () => {
  const secret = 'drill-secret';
  const stationKeys = { 'st-a': 'key-a' };
  const e = makeEngine({ verify: makeVerifier({ secret, stationKeys }) });
  const token = issueConnection(secret, { station: 'st-a', connId: 'c-1', notBefore: 0, expires: 20 });
  const good = msg('s1', 'st-a', 'water', 3, 30, { connToken: token });
  good.signature = messageSignature(stationKeys['st-a'], good);
  e.submit(1, 'west', good);
  assert.equal(e.messageStatus('st-a', 's1').state, 'delivered');
  // 伪造签名
  const forged = msg('s2', 'st-a', 'water', 3, 30, { connToken: token, signature: 'bad' });
  e.submit(2, 'west', forged);
  assert.equal(e.messageStatus('st-a', 's2').state, 'rejected');
  assert.equal(e.rejected.at(-1).reason, 'rejected_identity');
  // 过期令牌
  const stale = issueConnection(secret, { station: 'st-a', connId: 'c-2', notBefore: 0, expires: 5 });
  const late = msg('s3', 'st-a', 'water', 3, 30, { connToken: stale });
  late.signature = messageSignature(stationKeys['st-a'], late);
  e.submit(6, 'west', late);
  assert.equal(e.rejected.at(-1).reason, 'rejected_identity');
  assert.equal(contentDigest('x').length, 16);
});

test('保留容量：保留不超出入口保留份额，授权紧急报文在时限内获得可发放保留', () => {
  const e = new Engine({
    windowSec: 10,
    windows: [10, 20],
    entries: { west: { ordinary: 0, reserve: 5 }, east: { ordinary: 10, reserve: 0 } },
    contracts: [
      { id: 'c1', station: 'st-a', class: 'water', entrypoints: ['west'], notBefore: 0, expires: 60, reservedUnits: 5, tier: 1 },
    ],
  });
  // 普通流量占满窗口 0
  e.submit(1, 'east', msg('n1', 'st-n', 'photo', 10, 60));
  // 两条紧急报文共享 5 单位保留份额：第一条 3，第二条 2，第三条超出份额只能等待
  e.submit(2, 'west', msg('e1', 'st-a', 'water', 3, 25));
  e.submit(3, 'west', msg('e2', 'st-a', 'water', 2, 25));
  e.submit(4, 'west', msg('e3', 'st-a', 'water', 2, 25));
  assert.equal(e.messageStatus('st-a', 'e1').reservation.units, 3);
  assert.equal(e.messageStatus('st-a', 'e2').reservation.units, 2);
  assert.equal(e.messageStatus('st-a', 'e3').reservation, null);
  // 窗口 0 已满，紧急报文等下一窗口；窗口 1 依次发放后第三条才获得保留
  e.advanceTo(10);
  assert.equal(e.messageStatus('st-a', 'e1').state, 'delivered');
  assert.equal(e.messageStatus('st-a', 'e2').state, 'delivered');
  e.advanceTo(20);
  assert.equal(e.messageStatus('st-a', 'e3').state, 'delivered');
  assert.deepEqual(e.checkInvariants(), []);
});

test('空闲份额同窗借用：普通流量可借别入口空闲份额，保留容量不外借', () => {
  const e = new Engine({
    windowSec: 10,
    windows: [30],
    entries: { west: { ordinary: 2, reserve: 8 }, east: { ordinary: 24, reserve: 0 } },
    contracts: [
      { id: 'c1', station: 'st-a', class: 'water', entrypoints: ['west'], notBefore: 0, expires: 60, reservedUnits: 8, tier: 1 },
    ],
  });
  e.submit(0, 'east', msg('n0', 'st-n', 'photo', 24, 30));
  // west 持有一条 8 单位保留（本窗剩余容量不足，等待下一窗口）
  e.submit(1, 'west', msg('e1', 'st-a', 'water', 8, 25));
  assert.equal(e.messageStatus('st-a', 'e1').reservation.units, 8);
  assert.equal(e.messageStatus('st-a', 'e1').state, 'reserved');
  // east 的普通报文超出自身份额：只能借到 west 的空闲普通份额 2，保留的 8 不外借
  e.submit(2, 'east', msg('n1', 'st-n', 'photo', 26, 25));
  assert.equal(e.messageStatus('st-n', 'n1').state, 'waiting'); // 24+2=26 不够，保留容量不参与
  e.submit(3, 'east', msg('n2', 'st-n', 'photo', 2, 25));
  assert.equal(e.messageStatus('st-n', 'n2').state, 'delivered');
  assert.deepEqual(e.loans, [{ window: 0, from: 'west', to: 'east', units: 2, at: 3 }]);
  // 再一条普通报文：普通份额已无余量，保留容量仍不外借，等到过期
  e.submit(4, 'east', msg('n3', 'st-n', 'photo', 1, 8));
  assert.equal(e.messageStatus('st-n', 'n3').state, 'waiting');
  e.advanceTo(10);
  assert.equal(e.messageStatus('st-n', 'n3').state, 'expired');
  assert.equal(e.messageStatus('st-a', 'e1').state, 'reserved'); // 保留仍在，等待新窗口
  assert.deepEqual(e.checkInvariants(), []);
});

test('降额通知：不能撤回已用单位，剩余保留按保护等级与截止先后解除', () => {
  const e = new Engine({
    windowSec: 10,
    windows: [30, 30, 30],
    entries: { east: { ordinary: 22, reserve: 16 }, west: { ordinary: 2, reserve: 20 } },
    contracts: [
      { id: 'cA', station: 'A', class: 'water', entrypoints: ['east'], notBefore: 0, expires: 90, reservedUnits: 8, tier: 1 },
      { id: 'cB', station: 'B', class: 'cold', entrypoints: ['west'], notBefore: 0, expires: 90, reservedUnits: 8, tier: 2 },
      { id: 'cD', station: 'D', class: 'water', entrypoints: ['east'], notBefore: 0, expires: 90, reservedUnits: 6, tier: 1 },
      { id: 'cE', station: 'E', class: 'cold', entrypoints: ['west'], notBefore: 0, expires: 90, reservedUnits: 5, tier: 1 },
      { id: 'cG', station: 'G', class: 'water', entrypoints: ['east'], notBefore: 0, expires: 90, reservedUnits: 4, tier: 1 },
    ],
  });
  e.submit(1, 'east', msg('n1', 'N', 'photo', 22, 60));
  e.submit(2, 'east', msg('a1', 'A', 'water', 8, 30));
  e.submit(3, 'west', msg('b1', 'B', 'cold', 8, 24));
  e.submit(4, 'west', msg('e1', 'E', 'cold', 5, 24));
  e.submit(5, 'east', msg('d1', 'D', 'water', 6, 14));
  e.submit(6, 'east', msg('g1', 'G', 'water', 4, 15));
  e.capacityNotice(9, { window: 0, limit: 25, generation: 90 });
  e.capacityNotice(9, { window: 1, limit: 8, generation: 91 });
  e.capacityNotice(9, { window: 2, limit: 8, generation: 92 });
  e.advanceTo(30);
  // 窗口 1 容量 8：tier 相同按截止先后，d1(14) 保留，g1(15) 解除
  assert.equal(e.messageStatus('G', 'g1').state, 'decommitted');
  // 窗口 2 容量 8：e1(tier1) 优先于 b1(tier2)，b1 解除
  assert.equal(e.messageStatus('B', 'b1').state, 'decommitted');
  // 已发报文保留交付事实
  assert.equal(e.messageStatus('A', 'a1').state, 'delivered');
  assert.equal(e.messageStatus('D', 'd1').state, 'delivered');
  assert.equal(e.messageStatus('E', 'e1').state, 'delivered');
  // 窗口 0 已用 30 超出新上限 25：不可撤回，不算违规；其余窗口守上限
  assert.deepEqual(e.checkInvariants(), []);
  const decommits = e.trace.filter(ev => ev.kind === '保留解除');
  assert.deepEqual(decommits.map(ev => ev.message), ['G/g1', 'B/b1']);
});

test('断连与恢复：保留容量失联可用，积压无法承诺，历史用量不形成新额度', () => {
  const e = new Engine({
    windowSec: 10,
    windows: [20, 20, 20],
    entries: { west: { ordinary: 6, reserve: 6 }, east: { ordinary: 16, reserve: 4 } },
    contracts: [
      { id: 'cW', station: 'W', class: 'water', entrypoints: ['west'], notBefore: 0, expires: 90, reservedUnits: 5, tier: 1 },
      { id: 'cX', station: 'X', class: 'cold', entrypoints: ['east'], notBefore: 0, expires: 90, reservedUnits: 4, tier: 2 },
    ],
  });
  e.submit(1, 'east', msg('n1', 'N', 'photo', 16, 30));
  e.submit(2, 'west', msg('w1', 'W', 'water', 5, 25));
  e.disconnect(3, 'west');
  // 失联期间 east 的紧急报文须为 west 的保留容量让路
  e.submit(4, 'east', msg('x1', 'X', 'cold', 4, 12));
  // 失联入口的新报文只能暂存，值班员看到无法承诺
  e.submit(6, 'west', msg('n2', 'N', 'photo', 3, 28));
  assert.equal(e.messageStatus('N', 'n2'), null);
  assert.ok(e.trace.some(ev => ev.kind === '入口失联暂存' && ev.message === 'N/n2'));
  // 失联期间：已保留报文由入口自主发放
  e.advanceTo(10);
  const w1 = e.messageStatus('W', 'w1');
  assert.equal(w1.state, 'delivered');
  assert.equal(w1.autonomous, true);
  assert.equal(e.messageStatus('X', 'x1').state, 'delivered');
  // 恢复：暂存报文补交并发放；旧窗口用量仅解释历史
  e.reconnect(21, 'west');
  e.usageReport(21, 'west', { window: 1, units: 5 });
  assert.equal(e.messageStatus('N', 'n2').state, 'delivered');
  assert.ok(e.trace.some(ev => ev.kind === '历史用量回报' && ev.window === 1));
  assert.deepEqual(e.checkInvariants(), []);
});

test('重新分配：旧入口未确认释放的额度仍可能被它发放', () => {
  const e = new Engine({
    windowSec: 10,
    windows: [20, 20, 20],
    entries: { west: { ordinary: 8, reserve: 2 }, east: { ordinary: 4, reserve: 2 } },
  });
  e.pauseEntry(1, 'west');
  e.applied(2, 'east', { generation: 2, value: { ordinary: 12, reserve: 2 } });
  // east 借 west 已确认份额的空闲部分；west 暂停未确认，仍按 gen1 发放
  e.submit(3, 'east', msg('big1', 'N', 'photo', 15, 40));
  assert.deepEqual(e.loans.map(l => [l.from, l.to, l.units]), [['west', 'east', 3]]);
  e.submit(4, 'west', msg('wn', 'M', 'photo', 8, 40));
  // 本窗 west 剩余 8-3=5 不足 8，等下一窗口按旧版配置发放
  assert.equal(e.messageStatus('M', 'wn').state, 'waiting');
  e.advanceTo(10);
  assert.equal(e.messageStatus('M', 'wn').state, 'delivered');
  // 暂停期间收到新世代回执：按异常记录，不生效
  e.applied(12, 'west', { generation: 2, value: { ordinary: 2, reserve: 2 } });
  assert.equal(e.entries.get('west').ordinary, 8);
  assert.ok(e.trace.some(ev => ev.kind === '异常回执'));
  e.resumeEntry(15, 'west');
  e.applied(15, 'west', { generation: 2, value: { ordinary: 2, reserve: 2 } });
  assert.equal(e.entries.get('west').ordinary, 2);
  assert.deepEqual(e.checkInvariants(), []);
});

test('断连期间降额：失联入口的保留容量按承诺保留，不参与解除', () => {
  const e = new Engine({
    windowSec: 10,
    windows: [20, 20, 20],
    entries: { west: { ordinary: 0, reserve: 6 }, east: { ordinary: 16, reserve: 6 } },
    contracts: [
      { id: 'cW', station: 'W', class: 'water', entrypoints: ['west'], notBefore: 0, expires: 90, reservedUnits: 5, tier: 1 },
      { id: 'cX', station: 'X', class: 'cold', entrypoints: ['east'], notBefore: 0, expires: 90, reservedUnits: 5, tier: 2 },
    ],
  });
  e.submit(1, 'east', msg('n1', 'N', 'photo', 16, 30));
  e.submit(2, 'west', msg('w1', 'W', 'water', 5, 15));
  e.submit(3, 'east', msg('x1', 'X', 'cold', 5, 15));
  e.disconnect(4, 'west');
  // 窗口 1 降额到 10：west 的 5 单位保留按承诺预扣，east 的 x1(tier2) 竞争剩余 5 单位
  e.capacityNotice(5, { window: 1, limit: 10, generation: 9 });
  assert.equal(e.messageStatus('W', 'w1').state, 'reserved');
  assert.equal(e.messageStatus('X', 'x1').state, 'reserved');
  // 窗口 1 降额到 5：west 保留仍存，east 的 x1 无法兑现被解除
  e.capacityNotice(6, { window: 1, limit: 5, generation: 10 });
  assert.equal(e.messageStatus('W', 'w1').state, 'reserved');
  assert.equal(e.messageStatus('X', 'x1').state, 'decommitted');
  e.advanceTo(10);
  const w1 = e.messageStatus('W', 'w1');
  assert.equal(w1.state, 'delivered');
  assert.equal(w1.autonomous, true);
  assert.deepEqual(e.checkInvariants(), []);
});

test('报文状态查询：等待 / 保留 / 发放窗口 / 过期 / 另一入口交付均可查', () => {
  const e = new Engine({
    windowSec: 10,
    windows: [20, 20, 20],
    entries: { west: { ordinary: 0, reserve: 5 }, east: { ordinary: 20, reserve: 0 } },
    contracts: [
      { id: 'c1', station: 'st-a', class: 'water', entrypoints: ['west'], notBefore: 0, expires: 60, reservedUnits: 5, tier: 1 },
    ],
  });
  e.submit(1, 'east', msg('n1', 'st-n', 'photo', 17, 25)); // 窗口 0 剩余 3
  e.submit(2, 'west', msg('q1', 'st-a', 'water', 4, 12));
  assert.equal(e.messageStatus('st-a', 'q1').state, 'reserved'); // 已保留待发放
  e.submit(3, 'west', msg('q2', 'st-a', 'water', 5, 8));
  assert.equal(e.messageStatus('st-a', 'q2').state, 'waiting'); // 保留份额不足，等待
  e.advanceTo(10);
  assert.equal(e.messageStatus('st-a', 'q2').state, 'expired'); // 过期
  const q1 = e.messageStatus('st-a', 'q1');
  assert.equal(q1.state, 'delivered');
  assert.equal(q1.grantedWindow, 1);
  assert.deepEqual(e.checkInvariants(), []);
});
