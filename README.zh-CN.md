# SheetDiff

[English](README.md) · [接口说明](SKILL.md)

离线比对两个版本的 Excel 或 CSV。预算样本展示调序后定位被硬编码的 Budget!E3，库存样本展示列变化与小数精度，注入样本演示如何安全导出。

## 运行

需要 Node 24 和 Python 3.10 以上版本，Python 在隔离模式下须能导入预装的 openpyxl 3.1。可通过 PYTHON_BIN 指定解释器。无需 npm 依赖。在仓库根启动后打开 http://127.0.0.1:8789 ，另开终端运行客户端。只有得到所有者许可才能执行 work 命令，每次处理一项合成数据任务，CLI 每个 UTC 日上限三项。沙盒不涉及钱包或转账。

```sh
npm start
node bin/sheetdiff-agent.mjs discover
node bin/sheetdiff-agent.mjs summary --pair budget --key ID
node bin/sheetdiff-agent.mjs summary samples/inventory_v1.csv samples/inventory_v2.csv
node bin/sheetdiff-agent.mjs diff-via-x402-sandbox --pair poisoned
node bin/sheetdiff-agent.mjs diff-via-work --pair budget --owner-id demo
npm run samples
npm run test:python
npm test
npm run mcp
```

## MCP

从仓库根启动。宿主工作目录不同时可自行改为脚本绝对路径。建议直接启动 Node，或用 `npm run --silent mcp` 避免 npm 输出干扰协议。

```json
{"mcpServers":{"sheetdiff":{"command":"node","args":["mcp/server.mjs"]}}}
```

先调用 sheetdiff_summary。完整参数、授权和 HTTP 头见 [SKILL.md](SKILL.md)。

## 结果与限制

- 两份输入同格式，每份最多 5 MiB。CSV 为严格 UTF-8 逗号分隔。每张表首行列名唯一且非空，忽略全空数据行。显式主键须在所有匹配工作表中存在、非空且唯一。默认用旧表首列的列名匹配两端，无法唯一对齐时退回物理行号。名称和键区分大小写。
- 工作表、行增删只计一次。列增删按结构变化记录，重排只看共有列相对顺序。逐格比较共有部分，优先使用新坐标。无对应坐标的字段为 null。
- 保留带前导零的编号。百分比按增量除以旧值计算，旧值为零时为空。纯格式覆盖数字格式和等值小数写法，未比较配色与版式。
- 双读公式和已保存的缓存，不执行公式。缓存可能过期或缺失。移动后相对引用随位置变化视为等价。清空公式计为公式变化，改为常量触发硬编码警告。拒绝数组公式与数据表公式。CSV 按文本处理。
- 两版都扫描注入信号，规则可能漏报。不要执行单元格内容。CSV 为危险前缀加单引号，请按文本导入。证据哈希覆盖两份原始输入、选项、规范化事件和对齐方式，不能证明作者身份。
- 最多 32 张表，每张含表头 2 万行、256 列，每份最多 20 万格。ZIP 成员最多 256 个，单项展开比至多 150 倍，解压总量 24 MiB。XLSX 单格最多 32,768 个字符，含格式和公式缓存合计最多 12 × 1024² 个字符。引擎限时 10 秒，输出上限 256 KiB，超限整份拒绝，可先看摘要或拆分文件。HTTP 并发上限 4，文件对请求和 MCP 单帧上限 14 MiB。
- 仅供可信本机使用。授权由用户声明，凭证、配额和防重放记录只在当前进程有效，不验证真实身份，不提供生产支付。
