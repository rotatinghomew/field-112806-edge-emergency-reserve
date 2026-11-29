import test from 'node:test';
import assert from 'node:assert/strict';
import { runReplay } from '../src/replay.mjs';
import { listScenarios, runScenario } from '../src/scenarios.mjs';

test('资料回放：关键调度结果与资料语义一致', async () => {
  const { engine } = await runReplay();

  // m1 在 west 窗口 0 交付；east 的有效重传算另一入口交付；伪造副本被拒绝
  const m1 = engine.messageStatus('flood-a', 'm1');
  assert.equal(m1.state, 'delivered');
  assert.equal(m1.grantedWindow, 0);
  assert.equal(m1.deliveredEntry, 'west');
  assert.deepEqual(m1.copies.map(c => c.outcome), ['admitted', 'delivered_elsewhere']);
  assert.ok(engine.rejected.some(r => r.key === 'flood-a/m1' && r.reason === 'rejected_identity'));

  // bulk2 是普通流量，窗口 0 内借 west 空闲份额 5 单位交付
  const bulk2 = engine.messageStatus('pack-b', 'bulk2');
  assert.equal(bulk2.qualified, false);
  assert.equal(bulk2.grantedWindow, 0);
  assert.deepEqual(engine.loans, [{ window: 0, from: 'west', to: 'east', units: 5, at: 5 }]);

  // cold2 在窗口 1 降额后等窗，窗口 2 发放，未超过截止
  const cold2 = engine.messageStatus('pack-b', 'cold2');
  assert.equal(cold2.state, 'delivered');
  assert.equal(cold2.grantedWindow, 2);
  assert.ok(cold2.grantedAt < cold2.deadline);

  // m2 在 east 的重传按另一入口交付处理
  const m2 = engine.messageStatus('flood-a', 'm2');
  assert.deepEqual(m2.copies.map(c => c.outcome), ['admitted', 'delivered_elsewhere']);

  // loose 的签约已过期：发送者标签只作申请，按普通流量交付
  const loose = engine.messageStatus('dorm-c', 'loose');
  assert.equal(loose.qualified, false);
  assert.equal(loose.state, 'delivered');

  // 接收侧共 6 笔交付，每窗累计发放守住实际上限
  assert.equal(engine.receiver.length, 6);
  assert.equal(engine.usedIn(0), 12);
  assert.equal(engine.usedIn(1), 10);
  assert.equal(engine.usedIn(2), 8);
  assert.deepEqual(engine.checkInvariants(), []);

  // 值班员视图包含：降额、旧版回执、历史用量、解除安排、暂停/恢复
  const kinds = engine.trace.map(ev => ev.kind);
  for (const kind of ['回程上限调整', '旧版回执', '历史用量回报', '解除安排', '暂停接收配置', '恢复接收配置']) {
    assert.ok(kinds.includes(kind), `缺少事件 ${kind}`);
  }
  const notice = engine.trace.find(ev => ev.kind === '回程上限调整');
  assert.equal(notice.window, 1);
  assert.equal(notice.to, 12);
});

test('资料回放可以反复运行且结果确定', async () => {
  const first = await runReplay();
  const second = await runReplay();
  assert.deepEqual(
    second.engine.receiver,
    first.engine.receiver,
  );
  assert.deepEqual(
    second.engine.trace.map(ev => `${ev.at}:${ev.kind}`),
    first.engine.trace.map(ev => `${ev.at}:${ev.kind}`),
  );
});

test('补充演练场景全部通过不变量校验', () => {
  for (const name of listScenarios()) {
    const { engine } = runScenario(name);
    assert.deepEqual(engine.checkInvariants(), [], `场景 ${name} 存在违规`);
  }
});
