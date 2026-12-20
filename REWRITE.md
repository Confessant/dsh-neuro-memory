# 重写版验证记录

2026-12-21，北京时间。基线为 Confessant/dsh-neuro-memory 的 main 提交 c3dd4a7。上游与本机仅有 main。重写分支 codex/neuro-memory-rewrite 只检出上游四份 Markdown，原文档中的测试数、图片、命令和部署记录属于原版。没有找到可验证来源的网页版 Codex 分支。

## 可直接复用的组件

| 组件 | 适用范围 | 本地验证 |
| --- | --- | --- |
| [cc-connect v1.5.5](https://github.com/chenhg5/cc-connect/releases/tag/v1.5.5) | 已有飞书机器人接 Codex app_server。用 allow_from 和 allow_chat 限制到所有者私聊。 | Windows amd64 下载包 SHA-256 与官方一致。飞书连接 ready、收到私聊、启动 Codex 线程。桌面会话接续另验。 |
| [飞书 Node SDK](https://github.com/larksuite/node-sdk) | 自研桥接试验与诊断，不与 cc-connect 同时订阅同一个机器人。 | 1.78.0 已核对 onReady 与 wsConfig.pingTimeout。旧桥接只用于离线回归。 |
| [DSH 官方插件示例](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cookbook/extension-cookbook.md) | 宿主工具钩子、客户端入口与隔离。 | 目标 0.3.0-rc.4。插件默认使用独立的 neuro-memory-codex 目录，避免覆盖旧记忆。 |

## 可以借鉴的实现与不能直接套用的结论

- [OpenClaw PR 104384](https://github.com/openclaw/openclaw/pull/104384) 已合并。阅读 dedup.ts 差异后，建议把处理中、已完成、可重试失败分开。旧桥接已验证重复事件不重复执行，但崩溃后的回复补偿仍有限。cc-connect 的投递语义需单独实测。
- [飞书 SDK 183](https://github.com/larksuite/node-sdk/issues/183) 与 [233](https://github.com/larksuite/node-sdk/issues/233) 分别涉及启动提前返回和半开连接。旧桥接测试验证等待 ready，秒级存活检测使用 90 秒。Go 版 cc-connect 不继承这些 Node 参数。
- [Mem0 PR 6532](https://github.com/mem0ai/mem0/pull/6532) 提醒并发写入时不能依赖计算前的旧快照。重写版用独立写锁和事件 ID 去重，验证多进程及退出后的锁回收。该 PR 查阅时未合并。
- [DSH 1047](https://github.com/deepseek-ai/deepseek-harness/discussions/1047) 提到单条损坏使列表读取失败。本机隔离副本中现存一条主日志，926 帧均可解析，共 1548 条记录，末条 turn/end。目标会话只找到投影缓存与抢救提纲。
- [DSH 10975](https://github.com/deepseek-ai/deepseek-harness/discussions/10975) 涉及 0.2.1-rc.3 安装目录下的历史数据。本机用户目录与安装目录分离，尚无证据认定清理者或看门狗责任。
- [DSH 11258](https://github.com/deepseek-ai/deepseek-harness/discussions/11258) 提醒区分超时通知与真正终止。重写版将反思工作放到独立进程，未在真实用户会话做故障注入。
- [Codex 28503](https://github.com/openai/codex/issues/28503) 描述 WebSocket 超时回退。桌面进程更换后本会话所查日志未见新增 request_timeout 或 HTTP 回退。切换模型全过程尚未复验。
- [CSDN 飞书长连接与消息去重案例](https://blog.csdn.net/weixin_32597009/article/details/167318867) 用作异步收发和幂等性对照。未引入其 RAGFlow 环境或代码。

## 在新工作区验证

在仓库根目录执行以下命令。依赖测试数据仅放在测试临时目录。

```powershell
npm ci
npm --prefix plugin ci
npm --prefix plugin run build

node --test tests/*.test.mjs plugin/tests/host.test.mjs resident-agent/*.test.mjs
npm --prefix plugin run test:real
node resident-agent/verify-dsh.mjs
```

Node.js 25.9.0 上 27 项测试全部通过，包括 10 项引擎测试、4 项页面测试、6 项插件测试和 7 项常驻测试。浏览器实测使用本机 Chrome。另在 DSH 0.3.0-rc.4 运行两组隔离集成测试，均使用临时目录和脚本化模型。

- 工具调用缺失参数时拒绝该次调用，补齐参数后允许下一次执行，真实工具 post 和 result 均成功，收到 turn/end。
- 独立复盘通过 llm.stream 运行，验证固定标识、无可用工具和输出上限。监督进程异常终止后的重启和手册回滚有独立自动测试。
- 多步经验仅在同任务、同规模的成功轨迹顺序和参数结构一致时形成。参数由新调用逐步提供，失败、取消或方法撤回会阻止继续执行。不会将历史参数写进生成的 TypeScript 方法。
- 页面使用真实接口与引擎，测试覆盖空态、行内展开、失联保留、恢复、窄屏与键盘。实时接口需要宿主提供已认证的 webServer。离线历史页只使用标题、时间、计数及分类，不携带工具输入输出或用户原文正文。标题仍然可能有隐私内容，仅限本机保存。

## 历史查看与交付

从隔离备份的旧版 snapshot.json 创建只读 HTML。输出路径必须未被占用。原记录不写入在线引擎。

```powershell
node ui/archive.mjs <快照路径> <本机输出路径.html>
```

插件默认数据目录为 DSH_HOME 下的 neuro-memory-codex。构建产物在 plugin/index.js 与 plugin/client.js，可用 npm pack 打包。常驻进程使用独立目录，详见 [常驻运行及回滚说明](resident-agent/USAGE.md)。未向用户桌面 profile 写入插件，未开启登录自启，未使用真实付费模型。真实桌面侧栏的访问鉴权、长期准确率与误报率仍待验证。不得把运行目录、真实历史或密钥一起打包。
