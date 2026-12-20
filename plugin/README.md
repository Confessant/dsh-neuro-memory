> **当前重写版 0.1.0**　运行时入口为 index.js 和 client.js。默认目录为 DSH_HOME 下的 neuro-memory-codex。已在 DSH 0.3.0-rc.4 隔离宿主验证。下文为原版历史说明，旧版脚本、目录与测试数不适用。详见源码内 tests/REAL-DSH.md。

# DSH 神经感知与记忆插件

这是 `dsh-neuro-memory` 的 DSH 插件部分。它订阅真实 DSH Host 的会话/工具事件，在本地运行确定性引擎与极简实时控制台。

## 能力

- `session/event` 全量记录激活后投递的事件；`tools/pre-execute` / `tools/post-execute` / `tools/result` 观测每次工具尝试（含被拒与嵌套步骤）。
- 从真实用户内容反驳 + 真实返工，或工具真实错误 + 真实补救中确认惩罚点：默认「添加记忆级」（只提醒），只在同任务同规模稳定再犯且有可核验前提时进入「限制级」试用；限制只在本次 `pre-execute` 返回 deny，并把原因回给模型，补齐前提后重试放行。
- 重复干净成功的工具步骤形成经验点：提示词级 → 带参 TS 方法级（生成 `.ts` 并注册 `neuro_*` 可调用工具，内部逐步执行）或按证据不收束。
- 事件与快照持久化到本地 JSONL/原子 snapshot；带 schema、权限、失败降级、只读 route。控制台为固定七列真实数据表，支持行内证据展开。
- 所有显示均来自真实记录；没有人工审批/打分控件、没有写接口。

## 开发与测试

环境：Node.js ≥ 20；完整 Chrome E2E 与真实 DSH headless runner 还需要本机 DSH 0.3.0-rc.4 和 Chrome。

```powershell
npm run check          # 构建检查 + Node 测试（125 项）
npm run build          # 生成 index.js / client.js
npm run deploy:profile # 按 DSH_PROFILE_DIR 部署整包到 profile 副本（可选）
npm run deploy:check
```

配置：`dataDir` 可覆盖默认 `~/.dsh/neuro-memory` 数据目录。原始文本不脱敏、只保存在本机；不要把数据目录提交到版本库。

许可：MIT，见仓库根 LICENSE。
