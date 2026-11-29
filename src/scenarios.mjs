import { Engine } from './engine.mjs';

// 资料回放之外的补充演练：覆盖资料集中没有出现的
// 降额分诊、断连与恢复、重新分配与旧版配置交错的场景。
// 全部在本机合成，可反复运行。

function msg(id, station, className, units, deadline, digest) {
  return { id, station, class: className, units, deadline, digest: digest ?? id, verified: true };
}

export const SCENARIOS = [
  {
    name: 'triage',
    title: '降额分诊：上限收紧后按保护等级与告警截止先后解除保留',
    windowSec: 10,
    windows: [30, 30, 30],
    entries: {
      east: { ordinary: 22, reserve: 16 },
      west: { ordinary: 2, reserve: 20 },
    },
    contracts: [
      { id: 'cA', station: 'stationA', class: 'water', entrypoints: ['east'], notBefore: 0, expires: 90, reservedUnits: 8, tier: 1 },
      { id: 'cB', station: 'stationB', class: 'cold', entrypoints: ['west'], notBefore: 0, expires: 90, reservedUnits: 8, tier: 2 },
      { id: 'cD', station: 'stationD', class: 'water', entrypoints: ['east'], notBefore: 0, expires: 90, reservedUnits: 6, tier: 1 },
      { id: 'cE', station: 'stationE', class: 'cold', entrypoints: ['west'], notBefore: 0, expires: 90, reservedUnits: 5, tier: 1 },
      { id: 'cG', station: 'stationG', class: 'water', entrypoints: ['east'], notBefore: 0, expires: 90, reservedUnits: 4, tier: 1 },
    ],
    events: [
      { at: 1, run: e => e.submit(1, 'east', msg('n1', 'stationN', 'photo', 22, 60)) },
      { at: 2, run: e => e.submit(2, 'east', msg('a1', 'stationA', 'water', 8, 30)) },
      { at: 3, run: e => e.submit(3, 'west', msg('b1', 'stationB', 'cold', 8, 24)) },
      { at: 4, run: e => e.submit(4, 'west', msg('e1', 'stationE', 'cold', 5, 24)) },
      { at: 5, run: e => e.submit(5, 'east', msg('d1', 'stationD', 'water', 6, 14)) },
      { at: 6, run: e => e.submit(6, 'east', msg('g1', 'stationG', 'water', 4, 15)) },
      {
        at: 9,
        run: e => {
          // 同一轮调整：当前窗降额（已用不可撤回）+ 后续窗降额
          e.capacityNotice(9, { window: 0, limit: 25, generation: 90 });
          e.capacityNotice(9, { window: 1, limit: 8, generation: 91 });
          e.capacityNotice(9, { window: 2, limit: 8, generation: 92 });
        },
      },
    ],
    end: 30,
  },
  {
    name: 'disconnect',
    title: '断连与恢复：保留容量失联可用，历史用量不形成新额度',
    windowSec: 10,
    windows: [20, 20, 20],
    entries: {
      west: { ordinary: 6, reserve: 6 },
      east: { ordinary: 16, reserve: 4 },
    },
    contracts: [
      { id: 'cW', station: 'stationW', class: 'water', entrypoints: ['west'], notBefore: 0, expires: 90, reservedUnits: 5, tier: 1 },
      { id: 'cX', station: 'stationX', class: 'cold', entrypoints: ['east'], notBefore: 0, expires: 90, reservedUnits: 4, tier: 2 },
    ],
    events: [
      { at: 1, run: e => e.submit(1, 'east', msg('n1', 'stationN', 'photo', 16, 30)) },
      { at: 2, run: e => e.submit(2, 'west', msg('w1', 'stationW', 'water', 5, 25)) },
      { at: 3, run: e => e.disconnect(3, 'west') },
      { at: 4, run: e => e.submit(4, 'east', msg('x1', 'stationX', 'cold', 4, 12)) },
      { at: 6, run: e => e.submit(6, 'west', msg('n2', 'stationN', 'photo', 3, 28)) },
      {
        at: 21,
        run: e => {
          e.reconnect(21, 'west');
          e.usageReport(21, 'west', { window: 1, units: 5 });
        },
      },
    ],
    end: 30,
  },
  {
    name: 'realloc',
    title: '重新分配：旧入口未确认释放的额度仍可能被它发放',
    windowSec: 10,
    windows: [20, 20, 20],
    entries: {
      west: { ordinary: 8, reserve: 2 },
      east: { ordinary: 4, reserve: 2 },
    },
    contracts: [],
    events: [
      { at: 1, run: e => e.pauseEntry(1, 'west') },
      // 重新分配：east 确认 gen2（普通份额调高）；west 暂停，未确认，仍按 gen1 发放
      { at: 2, run: e => e.applied(2, 'east', { generation: 2, value: { ordinary: 12, reserve: 2 } }) },
      { at: 3, run: e => e.submit(3, 'east', msg('big1', 'stationN', 'photo', 15, 40)) },
      { at: 4, run: e => e.submit(4, 'west', msg('wn', 'stationM', 'photo', 8, 40)) },
      {
        at: 15,
        run: e => {
          e.resumeEntry(15, 'west');
          e.applied(15, 'west', { generation: 2, value: { ordinary: 2, reserve: 2 } });
        },
      },
      { at: 16, run: e => e.submit(16, 'west', msg('wn2', 'stationM', 'photo', 3, 40)) },
    ],
    end: 30,
  },
];

export function listScenarios() {
  return SCENARIOS.map(s => s.name);
}

export function runScenario(name) {
  const scenario = SCENARIOS.find(s => s.name === name);
  if (!scenario) throw new Error('未知演练场景 ' + name);
  const engine = new Engine({
    windowSec: scenario.windowSec,
    windows: scenario.windows,
    entries: scenario.entries,
    contracts: scenario.contracts,
  });
  for (const event of scenario.events) event.run(engine);
  engine.advanceTo(scenario.end);
  return { engine, scenario };
}
