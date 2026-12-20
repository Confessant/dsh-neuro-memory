> **重写版请看 [USAGE.md](USAGE.md)**。下文保留原项目说明。

# resident-agent

独立于 DSH 桌面窗口的常驻反思进程（Windows，Node.js ≥ 20）。它不是 DSH 插件里的定时器，而是一个自己的进程；通过 `run-forever.ps1` wrapper 自启/崩溃拉起。

## 它做什么

1. 定时心跳（默认 5 秒）并按周期（默认 5 分钟）醒来。
2. 增量读取本机 DSH 的神经记忆快照/原始事件/进化日志，维护持久游标与待处理批次。
3. 只有新事件、手动 wake 或待评估项时，才以真实 DSH headless 模型调用做复盘（固定独立 sessionId、隔离 DSH_HOME、只读权限、无写工具）。
4. 模型输出的复盘/风险/建议写入自己的 journal；可提出对自己的 `playbook.md` 做版本化改写。`versions/` + `active.json` 保留哈希、旧版本与理由；下一轮 prompt 读取新版本，后续指标变差或完整性校验失败会回滚。**它只能改自己的手册和日志，不会改 DSH 源码、插件代码或主神经记忆数据。**
5. 带 token 小时/日预算、最小间隔、超时、重试退避、熔断与无新事件不调用模型的约束。

## 配置与启动

复制配置并填入你的本机路径（把 `YOUR_USER` 换成 Windows 用户名，路径按实际安装位置调整）：

```powershell
Copy-Item config.example.json config.json
```

```powershell
node agent.mjs run       # 前台启动
node agent.mjs status    # 心跳/周期/游标/最近模型调用
node agent.mjs wake      # 立即唤醒一次
node agent.mjs stop      # 干净停止
node agent.mjs rollback  # 按帮助/版本回滚手册（以 agent 用法为准）
npm test                 # 自动测试
```

自动启动（可选，会修改当前用户的计划任务/HKCU Run，仅在该机器生效）：

```powershell
powershell -ExecutionPolicy Bypass -File .\install-autostart.ps1
powershell -ExecutionPolicy Bypass -File .\start.ps1
powershell -ExecutionPolicy Bypass -File .\stop.ps1
powershell -ExecutionPolicy Bypass -File .\uninstall-autostart.ps1
```

## 数据与安全

- 运行时目录 `data/`（状态、心跳、日志、隔离的 DSH headless home/凭据副本、模型调用记录、playbook 版本）已被 `.gitignore` 排除。
- 需要你本机已有的 DSH 登录；模型调用会把最近事件摘要发送给你自己配置的模型提供方。不要提交 `data/`、`.credentials.yaml` 或包含真实对话的日志/evidence。
- 这是**当前用户登录会话中的自启守护进程**，不是永远不坏的 Windows 服务：注销/关机期间不运行；依赖网络、账号令牌与 DSH 安装路径；真实模型改写尚未自然发生（机制由测试验证）。

许可：MIT，见仓库根 LICENSE。
