# 运行记录与复测

## 2026-12-21 12:35 北京时间

- 以 9ee6558 为基线。真实 DSH 0.3.0-rc.4 在隔离 headless 下验证了上下文提醒、单次拒绝、补齐放行，独立反思使用脚本化模型。桌面版已安装 @local/neuro-memory，在 desktop 配置的临时副本中执行 --dump-config 确认插件生效。没有重启用户应用，真实桌面侧栏点击、鉴权与刷新仍需实测。
- 新增拒绝事件与工具结果关联，防止规则把自己触发的失败当成强化证据。随机种子 1243089823、1223625642 回归覆盖 12 次干预、中断写入、快照损坏及重启。首次全量回归发现 Windows 并发写锁释放遇到 EPERM。修正为空目录有界重试，随后并发测试连续 8 轮通过。
- Windows 对照结果为 33 个 Node 用例、12 个 Python 用例通过。独立轮测 1518380237 和 637865670 均通过。Node.js 25.9.0，Python 3.14。增加测试后以实际测试输出为准。
- DSH-Neuro-Codex-Resident 在当前用户登录后运行，心跳 5 秒，复盘周期 20 分钟。请求的模型名称为 deepseekfalsh1214。本机只确认桌面设置 deepseek-flash，未核实两者等价，未配置独立复盘凭据。当前仅离线统计，不主张已运行指定模型。
- DSH-Neuro-Codex-Backup 每 20 分钟执行，已验证隔离恢复 34 个文件、4 条会话。缓存损坏、磁盘不足、并发、WAL 及异常快照保留见 backup/README.md。
- DSH-Neuro-Codex-Stability 每 20 分钟生成新随机种子，轮换引擎、插件、守护进程与浏览器测试。Windows 任务设 IgnoreNew，运行记录位于当前用户 LocalAppData 下 DSH-Neuro-Stability/runs.json，保留最近 504 次。Codex 本机心跳另行负责分析、补充测试、改代码和提交。日历文件 stability.ics 为同周期描述，仅导入日历不会执行代码。用户注销、电脑休眠或服务限额可能延迟执行。
- 下轮重点验证首次真实桌面加载、路由鉴权、监控进程长时间内存占用及真实模型目录。只在隔离副本注入故障。

## 复现

```powershell
npm ci
npm --prefix plugin ci
npm --prefix plugin run build
node --test tests/*.test.mjs plugin/tests/host.test.mjs plugin/deploy/*.test.mjs resident-agent/*.test.mjs
node plugin/tests/real-dsh.mjs
node resident-agent/verify-dsh.mjs
py -3.14 -B -m unittest discover -s backup
$env:NEURO_TEST_SEED='1243089823'
node --test tests/stability.test.mjs
```

## 本机操作

在仓库根目录操作。插件安装将备份配置并输出独立版本路径。桌面端下次完整启动后从侧栏打开「神经记忆」。仅当配置仍与部署记录匹配时才能自动回滚，防止覆盖后来的修改。

```powershell
node plugin/deploy/desktop.mjs install
node plugin/deploy/desktop.mjs verify
node plugin/deploy/desktop.mjs rollback <安装时输出的版本目录>
./ops/schedule.ps1 Status
```

轮测脚本接受 Install 或 Remove 参数。备份与常驻进程有各自的安装和停用命令，见 backup/README.md 与 resident-agent/USAGE.md。三项任务都依赖当前用户登录和本地仓库路径稳定。停止 Codex 心跳不会注销 Windows 任务。

## 2026-12-21 12:51 北京时间

在 339f44c 基线上复现两个独立故障。破坏最新正常快照中的会话文件、移除最新告警快照的校验文件，都曾使后续备份直接退出。修复后在临时夹具中验证新内容可隔离恢复、旧快照不变、重复告警复用。Python 3.14 的 14 项测试通过。实际监控心跳和 Windows 备份调度正常。未对真实记录注入故障。下轮继续测试所有历史基线均损坏、快照来源切换与磁盘不足叠加的情形。模型仍处于离线统计模式。

## 2026-12-21 13:14 北京时间

基于 03a3ed2，在隔离目录复现两处来源混用。正常快照清单全部损坏且模拟磁盘空间恢复后，另一来源曾写入告警快照。仅有告警快照的目录曾接受另一来源的正常快照。本次提交为备份目录绑定来源，在告警复用前也核验标记。Python 3.14 测试 17/17 通过。无标记且所有清单都损坏的旧目录无法可靠识别来源，需要新建目标。真实备份上次状态正常，常驻心跳正常，反思仍为离线统计。下轮检查并发首次发布及中断后标记，并回归真实隔离 DSH 插件。

## 2026-12-21 13:32 北京时间

基于 89b475b，新增两个来源争抢首次发布、标记发布后子进程突然退出、标记刷盘失败三项隔离测试。原流程未调用 fsync，故障注入未触发。现在先同步标记再发布，若同步失败则停止并清理临时文件。20 项备份测试通过，争抢测试另跑 12 次全部通过。中断遗留的 .pending-* 保留原状，重试后新快照可隔离恢复。进程退出测试不能证明物理断电后整个目录已持久化。真实隔离 DSH 插件成功拦截缺参并允许更正，反思适配器用脚本模型通过，无工具调用。13:31 本机备份正常，常驻仍为离线统计。下轮检查日志截断后的快照回退及浏览器状态刷新。
