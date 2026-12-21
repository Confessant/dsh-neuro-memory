# 重写版常驻监控

本目录的 README 保留原项目说明。重写版以本页为准。使用 Node.js 20 及以上版本，在本目录运行 `npm test`。测试自行创建临时目录和合成事件，不需要飞书、DSH 登录或模型。

在 PowerShell 中指定两个互不包含的目录。引擎目录必须已经存在，常驻目录应位于仓库外且仅本人可写。

```powershell
$env:NEURO_DATA_DIR = 'D:\neuro\engine'
$env:NEURO_RESIDENT_DIR = 'D:\neuro\resident'
node agent.mjs run
```

在使用相同环境变量的另一个终端中执行以下命令。

| 命令 | 行为 |
| --- | --- |
| `node agent.mjs status` | 输出最后心跳、游标和子进程状态 |
| `node agent.mjs wake` | 请求额外复盘，仍受调用间隔和预算约束 |
| `node agent.mjs rollback` | 请求回退一版手册 |
| `node agent.mjs stop` | 等待当前批次结束并退出 |

监控每 5 秒写心跳，每 20 分钟启动独立子进程，只读引擎快照。默认只做本地统计复盘。游标倒退时暂停，需核实数据来源。单实例锁为 `monitor.pid`。登录任务仅在心跳与锁匹配且监控和工作进程都已退出时才自动回收旧锁。没有自动安装启动项，也不会重启或停止 DSH。

可选的 `NEURO_REFLECTOR` 仅接受本人信任的本机模块路径。模块需导出异步函数 `reflect({sample, playbook, signal, maxTokens})`，返回 `{summary, playbook?}`。模块有本机用户权限，进程隔离不提供安全沙箱。只应使用能强制执行令牌上限、响应取消且不提供工具权限的适配器。调度器只传统计摘要和当前手册，按每次 8000 令牌保守预留，每小时 16000、每日 64000。60 秒超时，连续失败三次暂停一小时。内置 dsh-reflector.mjs 可选接入独立 DSH 模型，不附带凭据。

手册保存在 `versions/`，`active.json` 记录版本与理由。每批至少有三次新工具结果时，才评估错误率。错误率上升或版本内容校验失败时回退。错误率为整批粗略指标，不能推断单个任务的因果关系。手册只用于后续复盘。


## 监督与登录启动

在上述两个目录变量已设置时，运行 `node supervisor.mjs`。同时只能有一个监控实例。监督程序只在自己启动的监控异常退出时回收匹配的 PID 锁，等残余复盘进程退出后，依次等待 1、2、4、8、16 秒再试。持续快速崩溃会停止重试。它不会扫描或终止 DSH 进程树。`node agent.mjs stop` 使监控与监督程序一起退出。登录任务由 Windows 计划程序监管，失败每隔 2 分钟重试，最多 3 次，无时长上限，重入时跳过。

Windows 可按需选择当前用户登录后自动启动，仅支持离线统计。它记录 Node、脚本与两个数据目录的绝对路径，使用非提升交互令牌。移动文件后需重新安装。若同名任务已存在，请先检查，不要覆盖。下列命令默认演练，确认路径和用途后去掉 `-WhatIf` 才会修改计划任务。

```powershell
./autostart.ps1 -WhatIf
./autostart.ps1 -Action Remove -WhatIf
```

## 可选 DSH 复盘

在当前 PowerShell 中用受信任的密钥管理器注入独立的 `NEURO_DEEPSEEK_API_KEY`，只给本次进程使用。不要把密钥写入脚本、仓库或日志。真实模型调用会将统计摘要及当前手册发送给 DeepSeek，可能计费。设置 `$env:NEURO_REFLECTOR = (Resolve-Path ./dsh-reflector.mjs).Path` 后手动运行 `node supervisor.mjs`。默认找当前用户目录下的 Programs/DeepSeek Harness，可用 `DSH_INSTALL` 指向可信安装目录。若需恢复离线统计，先停止，移除两个环境变量后重新启动。

适配器针对 DSH 0.3.0-rc.4，在每次请求的临时目录中建独立 DSH_HOME，先检查合成配置中默认 headless-runner 已禁用，再用复盘插件直接调用一次 llm.stream。使用固定逻辑 ID neuro-review-v1，跨轮只通过手册和游标延续上下文。没有工具列表或执行循环，模型提出工具调用时拒绝结果。默认模型为 deepseek-official / deepseekfalsh1214。按输入 UTF-8 字节数和额外 512 单位预留开销，限制模型输出最多 1200 令牌。预算属于保守估算，不能替代供应方账单限额。

## 验收

- Windows 上 Node 25.9.0 运行 `npm test` 通过 8 项。包含独立监控与复盘进程测试、强制结束受监督监控、确认 PID 变化且游标不倒退，以及正常停止后不再被拉起。
- 在本目录执行 `node verify-dsh.mjs`。本机 0.3.0-rc.4 的真实 DSH headless 加载脚本化模型通过，断言无工具、固定会话标识、输出限制及未传入真实密钥。尚未验证真实付费模型。
- 登录任务已在本机启动，未修改真实 profile。脚本不更改系统执行策略。

## 心跳损坏时的恢复

监控进程在向工作进程下发任务前将两个进程的 PID 写入独立的 owner.json，工作结束后只保留监控 PID。启动和崩溃恢复时，至少一份心跳或归属记录必须与 monitor.pid 一致。所有匹配记录中涉及的进程都已退出且锁未变更，才允许回收。若两份记录同时损坏、进程仍存活或无法判断其状态，保留锁。正常停止会移除归属记录和锁。
