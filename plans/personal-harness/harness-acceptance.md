# 本机角色派单与订阅验收

2026-12-28，macOS arm64，基线 591ed7e5。Pi 1.12.0 和 Codex CLI 0.162.1 安装在 /opt/homebrew/bin。以下命令使用个人版可执行文件，在 Git 仓库根目录执行。

```sh
H="$HOME/.hapi-personal/hapi"
"$H" harness models
"$H" harness resolve plan
"$H" harness quota
"$H" harness run implement "$(git rev-parse HEAD)" < task.txt
"$H" harness run review "$(git rev-parse HEAD)" pi/zai-coding-cn/glm-5.3-flash < review.txt
```

## #5 与 #10

实施默认固定 Pi 智谱 glm-5.3-flash，审查和规划分别解析 Codex latest:luna 与 latest:astra。目录只展示执行器报告的能力，列出不保证可派单。具体版本不随家族升级。缺失的 gpt-6.3-astra 实测退出 1。目录更新、固定版本及家族失效用模拟目录验证。成功回执包含 requested、effective 和 head。

核对终端显示的任务、仓库、版本、模型及提示词，60 秒内输入本次 task UUID。无本机批准则停止。此机制依赖受信任的本机终端，无法防御已能控制终端的进程。任务内容不得包含密钥。只在受信任仓库运行。

- 三个角色均从已提交 HEAD 建独立快照。实施允许 Pi 读写文件，保留 worktree 供检查，按回执 cwd 运行 git diff 并检查未跟踪文件，处理后用 git worktree remove 清理。没有 shell，测试命令由操作者另跑。只读快照结束后移除。Codex 禁用 shell 和多代理，审查时将所需 diff 作为输入。临时目录可能被系统清理。
- 实测 Flash 只在独立副本把 x-y 改为 x+y，原仓库干净。Flash 只读与 gpt-6-luna 输入审查分别识别错误。测试脚本用伪终端模拟本地批准和错误 UUID。自动测试覆盖并行目录、外部 Git 变量、原目录消失、符号链接、子进程写入、过期、重放、错版本、跨会话 MCP 令牌拒绝和结束清理。
- 新命令要求 macOS sandbox-exec。工作区外只允许写临时状态和空设备。限制用户目录等位置的读取，仍允许网络和部分系统路径读取。执行器需要访问自身凭证。关闭派生、MCP 和会话管理入口，拒绝无隔离策略的组合。没有部署、删除会话或支付工具。不把本机策略外推至普通 HAPI 会话。手机审批、按余量自动切换及预留仍待后续任务。

## #2 与 #6

Pi 使用[智谱 Coding Plan 专用地址](https://docs.bigmodel.cn/cn/coding-plan/tool/others)，干净环境只给对应认证变量。两窗口计数从 219 经 227、235 至 247，套餐未耗尽。参考[智谱套餐说明](https://docs.bigmodel.cn/cn/coding-plan/faq)。原生 Codex 使用 ChatGPT Pro 登录，临时主目录无 API Key 或自定义模型供应商，原生查询显示无可用额外点数。[Codex 用量说明](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan)。两路排除普通按量 Key 后仍可只读。未改账户付费设置。窗口是账户汇总，无法分摊单次请求或证明账单金额。

个人 Runner 的 HAPI_PERSONAL_HARNESS=1 使 agent-quotas 只返回这两路脱敏数据。移除此变量并重载 Runner 可恢复原列表。缓存 30 秒，refresh=1 强制刷新。北京时间 13:30:28 通过已认证 HTTPS 入口刷新，对照智谱官方查询与原生 account/rateLimits/read，智谱 5 小时 2%、周 1%，Codex 周 4%，三项差异均 0 个百分点，重置时间一致。首轮 Codex 返回 error 和空窗口，再次刷新正常。查询失败不得当作剩余额度。同账户双入口以本机账户 ID 匹配去重，已用模拟凭证验证，本机未给 Pi 配置 Codex OAuth。未验 iOS 展示或 MiniMax 实账。

## #20 上游复用

复用 tiann/hapi #3041 的家族解析和 #3162 的单次授权修正。#3061 涉及 Runner、Hub 冲突，局部加入恢复会话必须保留原目录的检查。沿用已有 #3095、#3097、#3108。#3098 完整控制面和 #1788 Web 配置不阻塞本地命令。#3165、#3172、#2902 的界面和授权扩展以及 #3099 的会话管理不引入本次受限执行路径。
