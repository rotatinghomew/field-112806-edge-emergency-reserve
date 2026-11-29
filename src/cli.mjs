import { runReplay } from './replay.mjs';
import { listScenarios, runScenario } from './scenarios.mjs';
import { formatReport } from './report.mjs';

const [cmd, name] = process.argv.slice(2);

function usage() {
  console.log([
    '用法：',
    '  node src/cli.mjs replay            回放 data/ 演练资料',
    '  node src/cli.mjs drill <场景>      运行补充演练场景',
    '  node src/cli.mjs drill all         运行全部补充演练场景',
    '可用场景：' + listScenarios().join(', '),
  ].join('\n'));
  process.exitCode = 1;
}

if (cmd === 'replay') {
  const { engine } = await runReplay();
  console.log(formatReport(engine, { title: 'data/ 资料回放' }));
} else if (cmd === 'drill' && name) {
  const names = name === 'all' ? listScenarios() : [name];
  for (const n of names) {
    const { engine, scenario } = runScenario(n);
    console.log(formatReport(engine, { title: scenario.title }));
  }
} else {
  usage();
}
