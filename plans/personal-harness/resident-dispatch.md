# 个人常驻调度与失败升级（#12）

## 运行范围

使用 macOS 个人版 Hub 和本机 Bun。登录后 launchd 保持独立的 local.hapi.personal.dispatcher 进程。无登记时每 5 秒只查本地文件，不访问模型或 Hub。每次登记绑定一个会话、标记、时间段、仓库根目录、HEAD 和一个独立的 TypeScript 模块。需要已有的同名 .test.ts，且两文件在空目录中用 bun test 就能运行。暂不处理依赖安装或任意 shell 验证。普通会话仍沿用原有方式。

## 安装和撤销

使用已编译安装的同版本个人 CLI。先执行仓库根目录的构建和 plist 生成命令，检查目标用户及路径。仅在没有在途任务时更新。若已加载，先通过 launchctl bootout 卸载这个调度器，再加载新版本。Hub、Runner、隧道独立运行。

```sh
umask 077
home="$HOME/.hapi-personal"
plist="$HOME/Library/LaunchAgents/local.hapi.personal.dispatcher.plist"
bun build --target=bun hub/src/harness/resident.ts --outfile="$home/worker.js"
python3 scripts/personal-macos/dispatcher.py "$(command -v bun)" "$home/worker.js" > "$plist"
plutil -lint "$plist"
launchctl bootstrap "gui/$(id -u)" "$plist"
```

停用命令为 `launchctl bootout "gui/$(id -u)/local.hapi.personal.dispatcher"`。若不再随登录启动，把该 plist 移出 LaunchAgents。保留任务库和个人配置。

## 本机登记，手机发起

在受信任的目标仓库根目录，把 SESSION 替换为本次专用会话 ID，使用新标记。请勿在群聊或不受信任的仓库使用。

```sh
umask 077
SESSION='替换为会话ID' python3 - <<'PY'
from pathlib import Path
import time, json, os, subprocess
now = int(time.time()*1000)
arm = dict(session=os.environ['SESSION'], marker='TASK-13', directory=os.getcwd(),
           source='hub/src/harness/budget.ts', since=now, until=now+3600000,
           head=subprocess.check_output(['git','rev-parse','HEAD'],text=True).strip())
with (Path.home()/'.hapi-personal/dispatch-arm.json').open('x') as out:
    json.dump(arm,out)
PY
```

手机在登记会话发送一条文本，如「TASK-13 修复……。交给调度器处理，本会话只回复已登记，不调用工具。」消息必须在最新一页，只有一个同标记的新用户消息。调度器只认领一次。不要在入口会话另行授权操作工具。

本机核对 ~/.hapi-personal/approvals 下单次 UUID.request 文件的 root、version、model、operation 和完整 prompt。确认正确后在 55 秒内将同一 UUID 写入 UUID.answer，权限 0600，内容为 `{"task":"所核对的 UUID","decision":"approved"}`。拒绝可删除 request。不要自动批准目录中的请求。该机制信任本机用户及其进程，无法抵御拥有同用户文件权限的程序。决定、验证输出及任务库只留本机。

## 验证和恢复

- 首轮只允许测试差异。调度器在独立临时目录用受限的 Bun 进程运行同一回归两次，清空环境，限制读写、派生和网络。两次真实失败且失败用例一致才咨询一次。每轮验证有自己的尝试 ID，重复回执不重复计数。
- 专家得到问题、测试差异及失败证据，原实施模型在独立副本返工。沿用第一次测试内容复验。第三次失败即暂停。验证通过后由独立模型审查代码和测试两份差异，JSON 回执必须明确 kind 为 approve，返工与继续流程见 [手机派单](phone-control.md)。测试报告或任一模型自报成功都不足以完成任务。
- dispatch-status.json 记录最近一次运行状态。waiting-for-capacity 每分钟重新查询直到登记到期。operator-required 需要本机核查。业务或权限阻塞不消耗技术次数。待人工决定时保留记录，用新标记提交已澄清的任务。其他失败核查后才能重新登记，禁止直接重复投递结果不明的执行。dispatch-claimed.json 保存最近一次登记。进程退出后 launchd 恢复监听，无法确认的在途工作不会自动重做。
- awaiting-acceptance 表示还需人工检查回执和两个 worktree，合并变更并执行项目测试。按[调度说明](dispatch.md)使用 accept 或 cancel。每次只登记一项，避免覆盖待处理状态。iOS 专用决策界面和后台推送另行开发。

## 上游复用和验证范围

按 #20 核对 tiann/hapi #2768、#2788、#2251、#2773、#2786。沿用已有会话 ID、消息标记和本机账本，用任务、验证尝试及检查项关联阻塞和咨询。候选 PR 的分组、等回执及阻塞提示不包含实际执行验证与重试上限，本次没有引入另一套分组协议。新增 escalation_events 只在个人账本中创建，主库保持原样。

macOS arm64，基线 b8be38e5。PHONE-12 手机消息到自动认领约 3.4 秒。首轮工作树包含提前写入的实现，范围检查暂停，人工另存并移出越界改动后恢复原任务。两次全新目录运行同一条预算回归均出现预期 10、实际 90。首次专家派单无可用快照，补入等待重查后同一任务恢复，保留前两次验证。Astra 给出按同池、同窗口、同一时间戳取高用量的修复建议。Flash 在独立 worktree 修改实现，第三次复用原测试，21 项通过。两次失败来自同一未修复版本的两个独立测试进程。超限、重复、业务与权限等待、拒绝审查由自动化测试覆盖。

Luna 在独立会话核对测试差异、实现差异和实际测试输出后返回 APPROVE。终端验收后，在相同基线上重新登记原消息，账本和状态文件均为 completed，尝试记录保持 7 条，没有新增模型调用。
