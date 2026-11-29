import { readFeed } from './data.mjs';
import { Engine } from './engine.mjs';

// 把 data/ 下的演练资料回放给调度引擎：
// links 给出回程拓扑与各窗上限，grants 是站点签约保留，
// messages 从两处入口进入，controls 是控制面事件流
// （配置回执、暂停/恢复、回程降额通知、历史用量回报、额度释放）。
const CONTROL_PRIORITY = {
  applied: 0, 'control-paused': 0, 'control-resumed': 0,
  capacity: 1, usage: 2, released: 3,
};

export async function runReplay() {
  const [link] = await readFeed('links');
  const grants = await readFeed('grants');
  const messages = await readFeed('messages');
  const controls = await readFeed('controls');

  const engine = new Engine({
    windowSec: link.windowSec,
    windows: link.windows,
    entries: Object.fromEntries(link.entrypoints.map(id => [id, {}])),
    contracts: grants,
    // 资料中的 verified 是实验认证输入，回放时作为身份验证结果
    verify: (msg) => msg.verified === true,
  });

  const events = [
    ...controls.map(c => ({ at: c.at, prio: CONTROL_PRIORITY[c.kind] ?? 1, run: () => applyControl(engine, c) })),
    ...messages.map(m => ({ at: m.at, prio: 5, run: () => engine.submit(m.at, m.entrypoint, m) })),
  ].sort((a, b) => (a.at - b.at) || (a.prio - b.prio));

  for (const event of events) event.run();
  engine.advanceTo(link.windows.length * link.windowSec);
  return { engine, link };
}

function applyControl(engine, c) {
  switch (c.kind) {
    case 'applied':
      engine.applied(c.at, c.source, { generation: c.generation, value: c.value });
      break;
    case 'control-paused':
      engine.pauseEntry(c.at, c.source);
      break;
    case 'control-resumed':
      engine.resumeEntry(c.at, c.source);
      break;
    case 'capacity':
      engine.capacityNotice(c.at, { window: c.value.window, limit: c.value.limit, generation: c.generation });
      break;
    case 'usage':
      engine.usageReport(c.at, c.source, c.value);
      break;
    case 'released':
      engine.released(c.at, c.source, c.value);
      break;
    default:
      throw new Error('未知控制事件 ' + c.kind);
  }
}
