// 演练报告：时间线、报文台账、接收侧交付、值班员视图、不变量校验。

const STATE_NAMES = {
  waiting: '等待保留',
  reserved: '已保留待发放',
  delivered: '已交付',
  expired: '已过期',
  decommitted: '保留已解除',
  rejected: '已拒绝',
};

const COPY_NAMES = {
  admitted: '接纳',
  duplicate: '重复（按同一份交付）',
  delivered_elsewhere: '已在另一入口交付',
  duplicate_late: '迟到副本',
  rejected_identity: '身份未确认',
  rejected_content: '内容不一致',
};

const OPERATOR_KINDS = new Set([
  '回程上限调整', '保留解除', '无法承诺送达', '历史用量回报',
  '入口失联', '入口恢复', '入口失联暂存', '旧版回执', '异常回执',
  '解除安排', '暂停接收配置', '恢复接收配置', '回程通知忽略',
]);

function fmtValue(value) {
  if (value === null || value === undefined) return '-';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

export function formatReport(engine, { title }) {
  const lines = [];
  const push = (s = '') => lines.push(s);

  push('='.repeat(72));
  push(`演练报告：${title}`);
  push(`窗长 ${engine.windowSec}s，共 ${engine.baseLimits.length} 个窗口，基准上限 [${engine.baseLimits.join(', ')}]`);
  push('='.repeat(72));

  push();
  push('一、调度时间线');
  push('-'.repeat(72));
  for (const ev of engine.trace) {
    const { at, kind, ...rest } = ev;
    const detail = Object.entries(rest).map(([k, v]) => `${k}=${fmtValue(v)}`).join(' ');
    push(`t=${String(at).padStart(3)} [${kind}] ${detail}`);
  }

  push();
  push('二、报文台账（每条被接纳的报文可查询发放窗口 / 等待 / 过期 / 另一入口交付）');
  push('-'.repeat(72));
  for (const m of engine.messages.values()) {
    const grant = m.state === 'delivered'
      ? `窗口${m.grantedWindow} t=${m.grantedAt} 入口=${m.deliveredEntry}${m.autonomous ? '（失联自主发放）' : ''}`
      : '-';
    push(`${m.key} [${STATE_NAMES[m.state] ?? m.state}] 类别=${m.className} 单位=${m.units} 截止=${m.deadline} `
      + `紧急=${m.qualified ? `是(tier${m.tier})` : '否'} 发放=${grant}`);
    for (const c of m.copies) {
      push(`    副本 t=${c.at} 入口=${c.entry} → ${COPY_NAMES[c.outcome] ?? c.outcome}`);
    }
  }
  if (engine.rejected.length > 0) {
    push('  被拒绝的副本（不占用容量、不挤占有效发送）:');
    for (const r of engine.rejected) {
      push(`    ${r.key} t=${r.at} 入口=${r.entry} → ${COPY_NAMES[r.reason] ?? r.reason}`);
    }
  }

  push();
  push('三、接收侧观察（实际发放与站点交付状态）');
  push('-'.repeat(72));
  for (const r of engine.receiver) {
    push(`t=${String(r.at).padStart(3)} 窗口${r.window} 入口=${r.entry} 站点=${r.station} 报文=${r.id} `
      + `类别=${r.className} 单位=${r.units}${r.autonomous ? '（失联自主发放）' : ''}`);
  }
  const status = engine.stationStatus();
  for (const [station, items] of Object.entries(status.delivered)) {
    const total = items.reduce((s, r) => s + r.units, 0);
    push(`站点 ${station}：已交付 ${items.length} 条 / ${total} 单位；待交付 ${status.pending[station] ?? 0} 条`);
  }

  push();
  push('四、值班员视图');
  push('-'.repeat(72));
  const operatorEvents = engine.trace.filter(ev => OPERATOR_KINDS.has(ev.kind));
  if (operatorEvents.length === 0) push('（无）');
  for (const ev of operatorEvents) {
    const { at, kind, ...rest } = ev;
    push(`t=${String(at).padStart(3)} [${kind}] ${Object.entries(rest).map(([k, v]) => `${k}=${fmtValue(v)}`).join(' ')}`);
  }

  push();
  push('五、不变量校验');
  push('-'.repeat(72));
  const violations = engine.checkInvariants();
  if (violations.length === 0) {
    push('全部通过：各窗累计发放守住实际回程上限；同号报文只算一次交付；保留不超出份额。');
  } else {
    for (const v of violations) push(`违规：${v}`);
  }
  push();
  return lines.join('\n');
}
