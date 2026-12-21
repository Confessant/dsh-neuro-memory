# DSH 本机备份与隔离恢复

Windows 上使用 Python 3.14 标准库。备份程序无网络请求、无账户登录。可选 Windows 任务按当前登录用户权限运行。备份含对话及配置，可能含敏感信息，请用当前用户独享、受保护的本地目录或加密盘，不要上传。默认数据源取 DSH_HOME，未设置时取当前用户 .dsh。目标应独立于源码、DSH 安装及运行目录，优先另一物理盘。

## 操作

在此工具目录运行。下方 D 盘路径只作示例。每份快照带唯一时间戳，原件保持原位。

```powershell
py -3.14 -B -m unittest -v
$dest = 'D:\DSH-Rescue'
py -3.14 -B rescue.py backup $dest
$latest = Get-ChildItem -LiteralPath $dest -Directory -Filter 'ok-*' | Sort-Object Name -Descending | Select-Object -First 1
if ($latest) {
    py -3.14 -B rescue.py verify $latest.FullName
    py -3.14 -B rescue.py restore $latest.FullName
}
```

指定数据源可加 `--source 路径`。只操作实际 DSH 数据树或其离线副本。避免从未知第三方提供的备份执行恢复。首次备份确认会话数量符合预期。没有基线时，工具无法判断此前丢了什么。verify 针对此工具生成的新格式，旧 CSV 快照不能直接传入。restore 每次在快照同级新建独立 restore-*，再校验文件及会话摘要；它不会改写侧栏、启动宿主或覆盖已有 profile。

## 临时前台循环

```powershell
.\periodic.ps1 -Destination 'D:\DSH-Rescue' -Minutes 60
```

前台循环，Ctrl+C 可停止，关闭窗口后停止。加 -Once 可单次运行。每次重新校验上一次有效快照，输入完全一致时复用。告警或失败会退出，以免反复占满硬盘，需人工核对后重新启动。仅在控制台和快照上报告，不推送到第三方。保留历史不做自动轮转，注意剩余空间。异地副本需另行维护。

## 核验内容与限制

- 递归保存 sessions、storages、profiles、neuro-memory、neuro-memory-codex。跳过符号链接、目录联接、凭据文件、运行时、依赖和部分密钥格式，详见 manifest.json 的 skipped。跳过不保证文本中没有敏感数据。清单含各源文件与对应副本的大小、修改时间和 SHA-256。manifest.sha256 用于发现意外损坏，不提供签名认证。
- 读取前、复制后及生成快照后核实源清单。遇到文件变动最多尝试三轮。SQLite 主库、WAL 和回滚日志先复制到隔离目录，排除可重建的临时共享内存索引，然后使用 SQLite backup API 合并已提交内容并 quick_check。仅在副本打开数据库。持续高写入或独占锁可能阻止备份，此时请改在空闲时执行。没有跨多个数据库的原子事务保证。
- 识别不同版本的 .jsonl、.jsonl.zstd 和 .jsonl.zst，按 JSON 对象验证，支持多个压缩帧。记录会话 ID、标题和末事件的散列及条数，避免打印原文。无法验证语义完整性，缺少标题事件时摘要为空。每条压缩日志在内存中完整解压，超大日志需预留内存。
- 备份退出 0 表示已生成或复用 ok-*。退出 2 表示 alert-*，包括缺少会话、文件总量降幅超过 20%、会话消失、ID 更换、条数或文件长度减少、无法解析日志。损坏日志仍原样保留。退出 1 表示无法可靠完成。verify 对 alert-* 只证明副本一致，仍须查看 alerts。现有有效备份不会被覆盖。
- 测试使用临时合成夹具，涵盖拼接帧、JSONL 版本、SQLite WAL 未提交事务排除、源文件变动、截断、备份篡改、孤立恢复与告警。测试过程中不安装任务。

## Windows 计划任务

在本目录下使用 PowerShell。安装时按当前 DSH_HOME（未设置则为当前用户 .dsh）固定来源，目标为当前用户 LocalAppData 下的 DSH-Rescue。注册后立即执行一次，以后每 20 分钟运行，重复间隔 PT20M。任务使用登录用户的普通权限，需要该用户已登录。错过计划时系统会尝试补跑。安装后请保持此源码目录及 Python 3.14 路径可用。如移动目录、更新 Python 安装位置或切换 DSH_HOME，请重新安装。本地脚本必须来自可信版本。

```powershell
./schedule.ps1 Install -WhatIf
./schedule.ps1 Install
./schedule.ps1 Status
Get-Content "$env:LOCALAPPDATA/DSH-Rescue/backup-status.json"
# 需要停用时执行，只注销该任务，保留备份
./schedule.ps1 Remove
```

任务名称 DSH-Neuro-Codex-Backup。系统拒绝重叠启动，scheduled.py 额外使用文件锁。19 分钟超时后由系统结束本次运行。不要同时开启前台循环。与手工命令相比，计划任务增加了以下保护。

- 目标可用空间需超过 5 GiB 加三倍输入文件总大小。空间不足时，状态为 error，告警码 LowSpace，不删除历史备份。请定期核查空间。
- 输入未变化时复用已核验快照，包括相同异常快照。每次运行更新 backup-status.json，告警与失败另行追加到 backup-alerts.jsonl。这两份文件不含对话。任务退出码 0 为成功，1 为失败，2 为快照异常，3 为同一目标正忙。调度器自身启动失败或进程遭系统强制中止时，状态文件可能未更新，需核对时间及 LastTaskResult。告警仅保留在本机。
- Windows 当前用户的任务只在本机生效，不会随仓库发布而自动安装。未授权用户不应接触备份目录。机器损坏时同盘快照不能替代异地副本。

## 历史快照校验失败时

最新正常快照校验不通过时，工具保留原件，向前查找最近可校验的正常快照作为比较基线。本次稳定数据另存为 alert-*，并记录 BASELINE_DAMAGED。找不到可用基线时也会保留新数据，但无法判断旧记录缺失量。最新告警快照校验失败时记录 ALERT_DAMAGED 并重新捕获。告警状态不会自动提升为正常基线。请在隔离目录验证恢复，确认数据完整后使用新的独立备份目录重新建立基线。不要直接覆盖旧快照。

每个备份目录只对应一个源路径。首次发布快照时写入 .source.sha256，之后即使所有快照损坏，也能核对来源。旧目录首次使用时从最近一份校验通过的清单识别来源，包含只有告警快照的情况。若旧目录没有标记且所有清单都无法校验，或标记损坏，备份会停止写入快照。请保留旧目录并指定新的空目录。复制备份目录时请一并保留标记。
