# 应急回传通道的多入口防护配额

防护演练用抽象传输单元表示回程占用。监听端口可在本机分别扮演两台入口和回程采集端，演练资料均为合成控制事件和流量元数据。

使用 Node.js 22.23.4。运行 `npm test` 检查资料，运行 `npm run data` 查看数据源及记录数。
`npm run data -- links` 只输出这个来源的记录。

## 输入资料

每个来源使用 UTF-8 NDJSON，每行一个对象。id 为源内的记录或业务标识，是否可重复由来源定义决定。多来源记录按各自时间字段解释。

- `data/links.ndjson`。可用字段为 `id entrypoints windows windowSec`。entrypoints 为一个回程服务下的入口。windows 对应从第 0 窗起的容量上限。windowSec 为窗长，时间从演练 0 秒起。
- `data/grants.ndjson`。可用字段为 `id station class entrypoints notBefore expires reservedUnits tier`。grants 是站点签约保留来源。expires 不包含端点时刻。reservedUnits 为每窗诉求单位。tier 值越小，保护等级越高。
- `data/messages.ndjson`。可用字段为 `id at entrypoint station class verified digest units deadline`。id 是站点报文号，在同一站点内使用。verified 是实验认证输入。digest 是不可解析的合成内容指纹。deadline 为最迟交付时刻，不含该端点。
- `data/controls.ndjson`。可用字段为 `id at source kind generation value`。generation 为入口配置代号或回程通知代号，两类代号分别在各自来源内使用。capacity 记录所针对的窗口及实际总上限。

`src/data.mjs` 提供按来源读取原始对象的入口，`data/format.json` 保存导出字段和引用的对应关系。
