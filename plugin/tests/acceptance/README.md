# tests/acceptance — 独立验收（QA / t4）

本目录由 QA 独立编写，按 `docs/IMPLEMENTATION_SPEC.md` 的 AC-01～AC-28 验收；不修改生产源码。
夹具只存在于 `tests/acceptance/`，运行时数据目录一律使用系统临时目录（测试结束删除）。

| 文件 | 作用 |
|---|---|
| `_driver.mjs` | 独立 core 驱动：真实 DSH 0.3.0-rc.4 会话事件形状（`user/message` data 即消息本体、`assistant/message` 含 usage/stream 等），确定性时钟 |
| `core.acceptance.test.mjs` | 纯 core：投影/反驳/返工/惩罚定级/前提/限制 matcher/重复经验/方法候选与 TS/指标/同队列贝叶斯调级/降级/淘汰/恢复/元策略边界 |
| `_host.mjs` | 独立 Cordis 风格 ctx：事件、pre/post-execute 瀑布、tools/result、tools.register + 编程式 execute、systemPrompt.context、webServer.register、effect、假 HTTP 应答 |
| `host.acceptance.test.mjs` | 生成后的根 `index.js`：挂点与清理、全量原始记录、flush、动态回执、下游 additionalContexts 保留、限制级打回并回因/重试、方法工具注册/校验/失败透传/注销、只读路由 401/403/405/400/404/200/HEAD |
| `persistence.acceptance.test.mjs` | 快照+尾部重放、重复事件幂等、损坏快照/prev/原始行恢复、数据目录隔离、方法 TS 与工具跨重启恢复；最后一条为并发落盘回归（当前暴露 F4） |
| `ui-static.acceptance.test.mjs` | 构建同步、client 契约/枚举、极简首屏静态扫描、无演示/无审批/无固定次数门槛；最后一条检查 README/package 文案（待 t6 更新，当前暴露 F5） |
| `browser-e2e.mjs` | 真实 Chrome + React 18 + 最终 `client.js` + 真实 Host 路由（真运行时快照/证据，不是 mock 载荷）：空态、七列、实时≤2s、更新不清空/不跳滚动、行内证据点击与键盘、断线保留旧数据与恢复、仅 GET |
| `real-dsh/run-real-dsh.mjs` | 真实安装的 `dsh 0.3.0-rc.4 --profile headless --patch …` 在隔离临时 `DSH_HOME` 中加载根 `index.js`；脚本化 `LlmAdapter` 通过真实 `ctx.llm` 产出 6 个真实回合，真实 `ctx.tools` 注册夹具工具，走真实 AgentLoop/事件/工具流水线/pre-execute deny |
| `real-dsh/fixtures/*` | 仅测试用的脚本化 LlmAdapter 与夹具工具插件（不进生产构建） |
| `evidence/ui/` | 真实浏览器截图与 `ui-e2e-result.json`（最近一次运行） |
| `evidence/real-dsh/` | 真实 DSH 运行报告 `report.json`/`report.md`、原始事件/尝试日志、快照、进化日志、模型请求日志、工具执行日志（最近一次运行） |

## 命令

在插件根目录（`.dsh-created-plugins/917599bf-ffa3-4485-9395-e8f3551ff7b7`）运行：

```powershell
# 纯 Node 验收（不依赖 Chrome/DSH 桌面）
node --test tests/acceptance/core.acceptance.test.mjs tests/acceptance/host.acceptance.test.mjs tests/acceptance/persistence.acceptance.test.mjs tests/acceptance/ui-static.acceptance.test.mjs

# 真实浏览器 + 真 Host 路由（依赖临时夹具目录里的 react@18 / react-dom@18 / playwright-core）
$env:NEURO_UI_DEPS = "$env:TEMP\neuro-ui-harness\node_modules"
node tests/acceptance/browser-e2e.mjs

# 真实 DSH headless（Electron-as-node；不读写桌面 profile，使用临时 DSH_HOME 与临时 dataDir）
node tests/acceptance/real-dsh/run-real-dsh.mjs
```

`browser-e2e.mjs` 的依赖不在插件 package.json 中，仅自测用临时目录（`npm install --prefix $env:TEMP\neuro-ui-harness react@18.3.1 react-dom@18.3.1 playwright-core@1.49.1`）。Chrome 默认 `C:/Program Files/Google/Chrome/Application/chrome.exe`，可用 `NEURO_UI_CHROME` 覆盖。

`real-dsh/run-real-dsh.mjs` 使用已安装的 DeepSeek Harness Electron 可执行文件（`DSH_NODE_EXECUTABLE`）与安装内 `lib/bin.js`。所有检查项都会记录在 `report.json`；有失败项时进程退出码为 1（便于在缺陷修复前保留红色信号）。
