# 应急回传通道的多入口防护配额

防护演练用抽象传输单元表示回程占用。监听端口可在本机分别扮演两台入口和回程采集端，演练资料均为合成控制事件和流量元数据。

使用 Node.js 22.23.4。运行 `npm test` 检查资料并校验调度引擎，运行 `npm run data` 查看数据源及记录数。
`npm run data -- links` 只输出这个来源的记录。

## 演练服务

调度引擎（`src/engine.mjs`）是本机可反复运行的边缘防护演练服务：两处入口共享卫星回程的实际发放上限，
调度层是所有发放的唯一闸门。数据从本地演练入口进入，用合成的连接身份、时间和流量单位验证调度。

- `npm run replay`：把 `data/` 的四个来源回放给调度引擎，输出调度时间线、报文台账、接收侧观察、值班员视图和不变量校验。
- `npm run drill -- triage|disconnect|realloc|all`：运行资料集未覆盖的补充演练（降额分诊、断连恢复、重新分配交错）。
- `npm test`：资料契约检查 + 引擎行为测试 + 回放与场景的不变量校验。

### 行为与机制对应

- **紧急资格**：来自站点授权（`grants` 签约）、经过验证的报文身份（`src/identity.mjs` 合成 HMAC 令牌与签名）
  和未到期的告警类别；发送者自带的分类标签只作为申请，不具备资格的报文按普通流量排队。
- **保留容量**：被接纳的紧急报文在其时限内获得可实际发放的保留容量（不超出入口保留份额）；
  保留容量不外借，普通流量的空闲份额可在同一时间窗借给别处。
- **同号报文**：两处入口收到同一报文按同一份交付算一次容量；未能确认身份或内容不一致的同号报文被拒绝，
  不占用容量、不挤占有效发送。每条被接纳的报文可查询：在哪个窗口发放、仍在等待、已过期、还是已在另一入口交付。
- **配置世代**：入口可暂停接收新配置、可延迟回执；重新分配时，旧入口未确认释放的额度仍可能被它发放，
  调度层按入口已确认的配置核算可借出的空闲份额。
- **断连与恢复**：入口失联时其保留容量按承诺核算（入口仅自主发放已保留报文），值班员看到哪些积压报文无法承诺送达；
  恢复后旧窗口的用量仅用于解释历史，不形成当前窗口的新额度。
- **降额分诊**：降额通知不能撤回已经用掉的单位；剩余保留无法全部兑现时，先守住实际回程上限，
  再按站点保护等级、告警截止先后处理可用容量，标注受影响待发报文与解除安排，已发报文保留交付事实。
- **不变量**：每个窗口累计发放不超过实际回程上限（降额前已用单位除外）；同号报文只交付一次；
  保留总量不超出入口保留份额；过期报文不再发放。`Engine.checkInvariants()` 在每次演练结束时校验。

## 输入资料

每个来源使用 UTF-8 NDJSON，每行一个对象。id 为源内的记录或业务标识，是否可重复由来源定义决定。多来源记录按各自时间字段解释。

- `data/links.ndjson`。可用字段为 `id entrypoints windows windowSec`。entrypoints 为一个回程服务下的入口。windows 对应从第 0 窗起的容量上限。windowSec 为窗长，时间从演练 0 秒起。
- `data/grants.ndjson`。可用字段为 `id station class entrypoints notBefore expires reservedUnits tier`。grants 是站点签约保留来源。expires 不包含端点时刻。reservedUnits 为每窗诉求单位。tier 值越小，保护等级越高。
- `data/messages.ndjson`。可用字段为 `id at entrypoint station class verified digest units deadline`。id 是站点报文号，在同一站点内使用。verified 是实验认证输入。digest 是不可解析的合成内容指纹。deadline 为最迟交付时刻，不含该端点。
- `data/controls.ndjson`。可用字段为 `id at source kind generation value`。generation 为入口配置代号或回程通知代号，两类代号分别在各自来源内使用。capacity 记录所针对的窗口及实际总上限。

`src/data.mjs` 提供按来源读取原始对象的入口，`data/format.json` 保存导出字段和引用的对应关系。

## 代码结构

- `src/engine.mjs`：调度引擎（窗口上限、配置世代、资格判定、保留、借用、分诊、断连、台账、不变量）。
- `src/identity.mjs`：合成连接身份（HMAC 连接令牌、报文签名、内容指纹）。
- `src/replay.mjs`：把 `data/` 资料回放给引擎。
- `src/scenarios.mjs`：补充演练场景（降额分诊、断连恢复、重新分配）。
- `src/report.mjs` / `src/cli.mjs`：演练报告与命令行入口。
- `test/`：资料契约测试（`source.test.mjs`）、引擎行为测试（`engine.test.mjs`）、回放与场景测试（`replay.test.mjs`）。
