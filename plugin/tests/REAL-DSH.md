# Windows 本机 DSH 隔离验收

2026-12-21，Windows、DeepSeek Harness 0.3.0-rc.4、Node.js 25.9.0。原版 README 中的测试数与部署步骤只供了解历史版本。

从仓库根目录运行以下命令。若安装目录不同，先把环境变量 DSH_INSTALL 设为包含 DeepSeek Harness.exe 的目录。

```powershell
npm --prefix plugin ci
npm --prefix plugin run check
npm --prefix plugin run test:real
```

- check 重新构建 Host 和客户端，执行 6 项测试，覆盖只读接口、投影与去重、一次拒绝、方法注销、两个客户端插槽、面板字段过滤以及多步调用的顺序与取消。
- test:real 通过安装包 runtime/cli/bin/dsh.cmd 使用的 Electron CLI 路径启动真实 headless 宿主。每次在新建的临时目录中设置 DSH_HOME、用户目录、应用数据目录和工作目录，不复制任何登录配置。脚本只传递必要的系统环境变量，默认模型切换到离线适配器，关闭额外标题请求。测试不需要网络模型，也不改动桌面 profile。每个 CLI 调用超时 60 秒，结束后删除本轮临时目录。
- 三个合成会话提供同一工具缺少 value 后成功补齐的证据。真实 AgentLoop 依次调用两次测试工具。工具声明将 value 标为必填，缺参请求实际到达了 pre 钩子。第一次应被记忆规则拒绝，返回含 value 的理由。第二次补齐参数后通过，真实 post 与 result 都应成功。另检查 runtime-context 确实包含参数提醒。最终输出 NEURO_FIXTURE_OK，投影中有一条用户提问，末事件为 turn/end。测试脚本在任意断言失败时以非零状态退出。

## 本机验证发现

1. 该版本 Cordis 将对象形式 inject 中的 required 和 optional 当作服务名。改为数组依赖 tools 和 systemPrompt，按需查找 webServer，headless 启动后实际收到了工具事件。
2. 系统提醒与技能目录也会以 user/message 送达。使用 source.kind 排除这两类投影，保留原始事件用于本地复核。对无来源的旧记录仍兼容。
3. 只读面板只展示会话指标、可见文本、工具名和错误、规则摘要及方法名。原始事件和工具入参保留在本机数据目录，不返回面板。可见文本本身仍可能包含敏感内容。
4. 本轮没有加载真实模型或真实账号，未验证桌面 Web 服务的认证路由和视觉效果，也没有向个人 profile 安装插件。

参考 [DSH 插件开发示例](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cookbook/extension-cookbook.md)。本机最终判断依据为已安装的 dsh-headless、dsh-llm 及插件装载诊断，避免把其他版本的接口直接套用到 0.3.0-rc.4。
