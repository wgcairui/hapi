# Pi 与 Codex 协作验收（#2、#3）

2026-12-28，macOS arm64，HAPI 基线 1c80c5b、Pi 1.12.0、Codex CLI 0.162.1。手机使用已配对的独立公网 HTTPS 入口。不要把凭证、会话标识或本机路径写入工单。

## #2 执行器与用量

下文保留首次验收记录，最新结论见[订阅与隔离补验](harness-acceptance.md)。

在干净的独立工作树检查 git status，分别只读 scripts/personal-macos/resident.py。Pi 只开放 read，使用空白环境加 HOME、USER 和 PATH，明确指定 zai-coding-cn / glm-5.3-flash，关闭扩展和技能。原生 Codex 使用 ChatGPT 登录，移除 OPENAI_API_KEY、CODEX_API_KEY、OPENAI_BASE_URL，使用 --ignore-user-config --ephemeral -s read-only -m gpt-6-luna。明确要求它执行只读 grep。两者均返回 hub、runner、tunnel 和 13006。前后 git status 均为空。

Pi 的智谱 Coding Plan 入口使用本机保存的专用密钥。用同一凭证能读取套餐窗口，协作期间计数上升。原生 Codex 的账户查询返回 chatgpt，能读取订阅窗口。单独复测的小请求未观察到能逐笔归因的增量。只验证了进程不依赖通用按量环境变量，未变更账号计费设置，无法排除账号侧额外付费或证明每次扣量。#2 保留账单待验。后续 #6 使用独占采样窗口与账户明细交叉验证。

## #3 两次实测

1. Pi 通过 spawn_peer 指定 codex、gpt-6-luna、read-only 与 replyVia=hub。审查任务执行期间分别重启 Runner、Hub，检查 SQLite session_receipts。两次重启后均为 pending，完成后同一记录变为 delivered，原会话只收到一次带约定标记的回复。
2. iPhone 发出 PHONE-3，Flash 实施两个 Pi 工具的 replyVia 参数和回归测试。消息发到了已有 sandbox 会话，Pi 找到了同机主检出目录。Runner 的 workspace-root 限制浏览和启动，不能替代执行器的文件系统隔离。审查用工作树仅复制两个文件的差异。原 Pi 会话的 spawn_peer 遗漏 model，Codex 默认模型不受账户支持，失败信息返回原会话。人工将同一只读子会话设为 gpt-6-luna，通过 ping_peer 重试后，REVIEW-3 回执及 Pi 总结均在原会话可查。两次授权只限对应调用。模型切换未自动化。
3. 审查后限定 replyVia 取值为 caller 或 hub，验证完整启动链传入会话凭证。审查副本缺少的 runPi 改动已在集成分支覆盖。真实协作使用原运行版本，新增逻辑另以源码测试、真实 Pi MCP 发现和编译验证。

## 上游取舍与复验

- #20 已核查。#2 暂无替代。复用已合并的 tiann/hapi#2748，不重复实现回执。组合 #2906 (bfd12b93) 与 #3095 (ac2d13b0)，保留禁用同伴工具时的本会话工具及认证。移植 #2788 (5c514a72)，复用现有唤醒路径并校验替代会话的命名空间。
- #2768、#2786 的列表和分组展示、#2773 的组长工作流不影响本次单组回执，留给 #12。手机发起的实际任务只涉及两个 Pi 文件，其他改动来自此次集成与审查。
- 从 hub 目录运行 bun test，覆盖离线重试、相同任务重复登记、解除阻塞后抑制提示及跨重启去重。从 cli 目录运行 vitest run src/pi src/claude/utils/startHappyServer.test.ts src/modules/sessionWaiting src/modules/sessionJob。MCP 测试通过真实本机 HTTP，等待状态和已有任务更新使用测试替身。未认证、错误凭证及仅有传输会话 ID 均应拒绝。
- 真机复验时使用独立工作树，指定可用模型及只读权限，审批前核对工具实参。分别核查工具调用、子会话结果、Hub 回执和手机显示，不能仅按 delivered 判断审查是否成功。
