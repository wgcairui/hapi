# macOS 个人常驻服务

对应 #23。Hub、Runner 和 SSH 分别交给当前用户的 launchd 管理。登录后加载，退出或崩溃后重新启动。启用 FileVault 的 Mac 仍需先解锁登录。注销、关机、睡眠期间无法远程使用。服务恢复不保证原任务自动续跑，沿用 #1 的恢复开关。

另可安装[个人调度器 LaunchAgent](../../plans/personal-harness/resident-dispatch.md)。它独立于下方三个服务，仅处理本机预先登记的任务。

## 前提

- 已配对的独立 `~/.hapi-personal`，目录权限 0700，内有可执行文件 `hapi` 和已有配置。保留原有认证和数据库。工作区要用实际允许手机操作的目录。
- Homebrew 的 Pi 和 Node 在非交互 PATH 上可执行。先检查 `ssh -o BatchMode=yes -o StrictHostKeyChecking=yes <主机> true`，确保重登后无需交互。不要把令牌、密码或私钥复制到 plist。
- Linux 端已有独立 HTTPS 入口，Nginx 将请求发到专用目录内的 `hub.sock`。仅 SSH 用户可写目录，容器内 nginx 组有穿越权限。目录已挂载至容器的 `/etc/nginx/acmeout/.hapi`。需要已获授权的 Docker 访问权限，Docker 本身具有高权限。仅供一个 Mac 使用该入口。
- SSH 每次连接使用临时 socket，设好权限再原子替换固定入口，避免旧连接或断线残留占用路径。保活检测失联后由 launchd 重新建立连接。

## 生成配置

在仓库根目录运行。替换示例值，SSH 主机名可使用本机 SSH 别名。使用带 Python 3.9+ 的 Xcode 命令行工具，保留生成时使用的 Python 路径和脚本。生成器只写入暂存目录，遇到同名文件会停止。

```bash
umask 077
stage=$(mktemp -d)
install -m 600 scripts/personal-macos/resident.py "$HOME/.hapi-personal/resident.py"
/usr/bin/python3 "$HOME/.hapi-personal/resident.py" gen \
  --staging "$stage" --sandbox "$HOME/Code/hapi-sandbox" \
  --external-url https://hapi.example.org --host gateway \
  --linux-dir /srv/private/.hapi --container nginx
```

此配置固定使用本机回环地址 13006，关闭内置 relay 和移动推送。远端需要 GNU mv、tail 和 Docker。离线测试使用 `python3 -B -m unittest discover -s scripts/personal-macos`。

## 加载和回退

先核对 plist，确认同名任务不存在。若在手工运行旧实例，先停旧 Runner 和 Hub。旧隧道应在新隧道接管后退出。

```bash
domain="gui/$(id -u)"
agents="$HOME/Library/LaunchAgents"
mkdir -p "$agents"
for file in "$stage"/*.plist; do
  plutil -lint "$file" || break
  dest="$agents/$(basename "$file")"
  test ! -e "$dest" && install -m 600 "$file" "$dest" && launchctl bootstrap "$domain" "$dest" || break
done
for job in hub runner tunnel; do
  launchctl print "$domain/local.hapi.personal.$job" | grep 'state ='
done
```

用公网 `/health`、已配对客户端的在线机器列表和实际会话回复验收。没有运行中任务时，可对单个任务执行 `launchctl kill SIGKILL "$domain/local.hapi.personal.tunnel"` 模拟退出，复查 PID 和公网。SSH 每 15 秒检测连接，连续 3 次无响应后退出。进程频繁退出时 launchd 会限速。进程仍在但应用卡死、系统休眠、凭据失效不在自动恢复范围内。

卸载时只移除自己安装的三个任务，保留二进制、数据库与配对配置。先确认没有任务在执行。

```bash
for job in tunnel runner hub; do
  label="local.hapi.personal.$job"
  launchctl bootout "$domain/$label" && rm "$agents/$label.plist"
done
```

恢复原手动启动方式时，需重新建立旧隧道并处理遗留的专用 socket。
