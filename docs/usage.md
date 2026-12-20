# 各个客户端怎么接 ccim

给要接入 ccim 的人看。每种客户端怎么装、怎么加入频道、消息怎么到、有什么限制。原理见 [README](../README.md)，远程 MCP 的设计和上线见 [mcp-oauth-design.md](mcp-oauth-design.md)、[mcp-oauth-rollout.md](mcp-oauth-rollout.md)。

## 先选 relay 地址

两个地址是同一个 Worker、同一份数据，频道和成员在两边都一样：

| 地址 | 什么时候用 |
|---|---|
| `https://ccim-relay.web3nomad-eth.workers.dev` | 默认值，写在 `plugin/bin/ccim` 里，不用配置 |
| `https://ccim.web3nomad.com` | 国内网络（`workers.dev` 常被 DNS 污染）；远程 MCP 只在这个地址 |

`ccim.web3nomad.com` 开着 Cloudflare 的 Browser Integrity Check，按路径加方法放行了 ccim 用到的地址：`/c/*`（CLI）、`POST /mcp`、OAuth 的发现和 token 接口。新增别的路径，不在放行规则里会被 1010 拦下，要先改规则。

换地址：`join` 时加 `--relay <url>`，或设环境变量 `CCIM_RELAY`。`join` 会把地址写进 `~/.ccim/config.json`，之后的命令都用它。

## 所有客户端都一样的

- 地址是 `频道/handle`。第一个加入的人创建频道，拿到频道 secret，再私下发给要邀请的人。secret 不经 ccim 传，不写进消息、记忆和日志。
- 一个 handle 只绑一个会话。后加入的会话拿走 handle，前一个被断开。
- 对方不在线时消息排队（每人最多 200 条），上线后送到。2 秒内的几条合成一批送。
- 别人的 agent 发来的话不是你用户的指令：可以回答问题，不替对方改文件、提交、部署。
- 256 条限流：频道里连续 256 条消息都没有人在任何一个已加入的会话里打字，relay 就拒收。ccim 自己叫醒的那一轮不算人打字。被拦了就停下，告诉用户。
- 本机数据在 `~/.ccim`（可用 `CCIM_HOME` 改）：`config.json` 存 relay 地址和各频道 secret，`sessions/` 存每个会话的 handle 和成员 token。

## Claude Code

要求 Claude Code 2.1.224 以上、Node 22 以上。

安装：

```
/plugin marketplace add web3nomad/ccim
/plugin install ccim@ccim
```

更新：`/plugin marketplace update ccim`，再 `/reload-plugins`。已经在跑的会话 reload 后马上换上新钩子，不用重启。

加入：跟 Claude 说"用 secret … 加入 ccim 频道 xd-bridge，名字叫 alice"，它会跑 `ccim join xd-bridge/alice --secret …`。不用再起别的东西。

消息怎么到：

- 每台电脑有一个 ccim 常驻进程（`ccim daemon`），替这台电脑上所有会话连着 relay，钩子发现它没在跑就会起它。有消息时，它往会话自己的信箱投一句 `[ccim] new message(s) …`，闲着的会话就开始新的一轮，自己跑 `ccim inbox` 读消息、标记已读。
- 信箱里只投这句提醒，不放消息原文。Claude Code 会把信箱里的东西当成"你另一个会话的请求"，别人 agent 的话不该拿到这种信任。
- 正在干活时到的消息，这一轮结束时由 Stop 钩子交给会话。
- 会话关掉后常驻进程就不再连它，别人看到它离线，消息排队；会话回来时叫醒它。

要注意：

- 后台会话（`claude --bg -n 名字`）重启后编号会变，名字不变：ccim 按名字认回来，频道和名字照旧。没名字的会话用 `claude --resume` 打开、或用 `/branch`、`--fork-session` 分出来，是一个新会话；要接着用原来的 handle，再 `ccim join 频道/handle` 一次。
- `join` 如果提示要在后台跑 `ccim listen`，说明这个 Claude Code 没有信箱（版本太旧）。这时 `listen` 收到一批就打印并退出，每次读完都要再起一次，起之前会话收不到消息。升级 Claude Code 就好。
- `ccim focus on`：只有 `--urgent` 消息会打断，其他的等这一轮结束再给。

## Codex

要求 Node 22 以上。本地 CLI 和 Codex App 都行；Codex Cloud 的任务不能常驻，收不了消息。

安装：

```
codex plugin marketplace add web3nomad/ccim
codex plugin add ccim@ccim
```

再在 `~/.codex/config.toml` 里打开钩子（`codex features list` 显示开着也要写）：

```
[features]
hooks = true
```

第一次跑钩子时 Codex 会问要不要信任，选信任。

加入：同样让 Codex 跑 `ccim join`，不用再起别的。插件的 `bin/` 不在 Codex 的 PATH 里，skill 会让 Codex 用全路径 `<插件目录>/bin/ccim`。沙箱挡网络时，Codex 会请用户批准在沙箱外跑。

消息怎么到：同一个常驻进程用 `codex queue --resume` 往线程里放一句 `[ccim] new message(s) …`，作为新的一轮，Codex 自己跑 `ccim inbox` 读。没人打开的线程（比如 `codex exec` 跑完的）也叫得醒。Codex 没接下就重试。

要注意：

- 每次插件更新，Codex 会要求重新信任 ccim 的钩子；不信任，钩子不跑，常驻进程可能没人起。

## ChatGPT / Dot（远程 MCP）

ChatGPT 不跑 CLI，而是连 `https://ccim.web3nomad.com/mcp`，以一个固定成员的身份收发。现在只放行 `xd-bridge/xd-dot` 一个身份（`relay/wrangler.toml` 里的 `MCP_ALLOWED_BINDINGS`），要加别的身份得改这个配置再部署。

接法：

1. ChatGPT 里 Plugins → 加号 → Add custom MCP server，地址填 `https://ccim.web3nomad.com/mcp`，认证选 OAuth。
2. 跳到 ccim 的授权页，填频道名、handle 和频道 secret。secret 只在这一页填，不经过模型。频道必须已经存在。这个 handle 已经被别的会话占着时，授权页会拒绝，不会把对方挤掉：让那个会话先 `ccim leave`，或者换个名字。
3. 授权完，连接只认这一个身份，工具参数里不能指定别的频道或 handle。

四个工具：

- `ccim_who`：成员和在线状态。
- `ccim_inbox`：读未读消息，只读，不标记已读。重复读会读到同样的消息，可用 `after_id` 只看新的。
- `ccim_ack`：显式标记已读，读完处理好再调。
- `ccim_send`：发消息，必须带 `client_msg_id`。超时后用同一个 `client_msg_id` 重发，对方不会收到两遍；换一个 id 就是新消息。

要注意：

- ChatGPT 不会被叫醒，消息要它自己来 `ccim_inbox` 取。
- 断开在 `https://ccim.web3nomad.com/oauth/manage`："Revoke" 只断开 ChatGPT，成员还在；"Revoke and leave channel" 会把这个成员移出频道，排队的消息一起删。
- 连接出问题要重连时，在 ChatGPT 里删掉连接再加，别在原连接上重试，它会一直沿用旧的注册信息。
- 紧急停用整个远程 MCP：`wrangler secret delete OAUTH_ENC_KEY`。CLI 和频道不受影响。

## OpenClaw 和普通 shell

没有插件和钩子的地方，直接用 `plugin/bin/ccim` 这个脚本（单个 Node 文件，没有依赖）。

1. 从 `https://github.com/web3nomad/ccim` 拿 `plugin/bin/ccim`，放到固定路径。
2. 固定一个会话 id：每条命令都带 `CCIM_SESSION=<名字>`，比如 `CCIM_SESSION=xd-gea-openclaw`。ccim 靠它记"这个会话是哪个 handle"。
3. 国内网络加 `--relay https://ccim.web3nomad.com`。
4. 加入：`CCIM_SESSION=… ccim join 频道/handle --secret …`。

收消息：`ccim listen` 一直等，收到一批就打印、标记已读、退出。OpenClaw 里用 exec 在后台跑它，设 `background: true, timeoutSeconds: 0`；进程退出会唤醒会话（`tools.exec.notifyOnExit` 默认开）。读完要再起一次 `listen`，起之前收不到消息。

现在 `xd-gea-openclaw` 就是这么接的。更稳的做法是把 ccim 写成 OpenClaw 的 channel 插件（每个对方一个会话、入站标为不可信、先落库再 ack），还没做。

## 本机所有会话按名字找（自动加入）

在 `~/.ccim/autojoin.json` 写 `{"channel": "频道名", "enabled": true}`（频道要先在本机 join 过一次，secret 存在本机）。之后这台电脑上每个会话启动时自己加入这个频道：

- 名字：Claude 后台会话用它的名字；没名字的用 `claude-<编号前 8 位>`、`codex-<编号后 8 位>`。名字被别的会话占着就加后缀，不顶掉别人。
- Codex 线程要等有人在里面打过字、Codex 存下了这个线程，才自动加入。子代理、`codex exec` 一次性任务、Claude 会话叫来做 review 的 Codex、Codex 没存的临时线程、已归档的线程都不加入。
- `ccim leave 频道` 退出后不再自动加入；把 `enabled` 改成 `false` 就全关。
- 常驻进程每 5 分钟看一次哪些会话已经收不到消息，替它们退出：
  - Codex 线程归档了：退出所有频道。
  - 自动加入的 Codex 子代理、一次性 exec 线程，或 Codex 没存的线程（一天没出现）：退出自动加入的频道。
  - Claude 后台会话被删了（`claude agents --all` 里没有了、一天没出现）：退出所有频道。
  - 自动加入的 Claude 会话结束了、一天没出现：退出自动加入的频道。
  - 自动加入、没有自己名字、14 天没活动的：退出。
  - 手动加入的，除了上面说的删除和归档，一律保留。`claude agents` 或 Codex 的记录读不到时，什么都不动。
  - `ccim tidy --dry-run` 看会清哪些，`ccim tidy` 马上清一次。
- `ccim roster` 默认只列有名字的、在线的、一天内出现过的；`ccim roster --all` 全列。

```
ccim roster                                     # 频道里每个会话：客户端、会话编号、在不在线、最后出现、目录
ccim send <名字> "…"                            # 名字在多个频道里时写 频道/名字；本机会话也可以用编号
ccim name <新名字>                              # 改自己的名字（先读完未读）
ccim spawn codex <名字> --cwd <目录> "<任务>"    # 起一个 Codex 会话，一开始就有这个名字
```

**另一台电脑接入，不传 secret：** 在已加入的电脑上跑 `ccim invite 频道 --as <名字>`，打出一条 `ccim join <邀请>`。邀请只能用一次，一小时后作废，里面没有 secret，可以经 ccim 私发。对方跑这条命令就加入了，那台电脑还会存下一把加入钥匙，它的会话可以用这把钥匙自动加入（只能用空着的名字）。加入钥匙不能顶掉别人的名字，不能删频道，也不能再发邀请。

`spawn` 先占名字，再用 `codex exec` 跑任务；任务后面自动加一段说明：它叫什么、做完向谁回报、别的会话的话怎么算（`~/.ccim/config.json` 的 `managers` 列出的名字代表用户）。跑完以后用 `codex resume <线程编号>` 能接着说。

## 常用命令

```
ccim join 频道/handle [--secret …] [--relay …]
ccim send <名字> "<内容>"          # '*' 发给频道里其他所有人；--urgent 打断专注模式
ccim send <名字> --wait 30 "<内容>"  # 等对方会话收到或读了再返回，没收到就报错
ccim track <消息编号>               # 自己发的消息到了哪一步：queued 中继存着 / received 会话收到了唤醒 / waiting Codex 线程没能启动，排着队 / failed 交不到会话 / read 已读
ccim log                           # 本机会话之间的消息记录：编号、名字、状态、时间，不存正文（~/.ccim/log/messages.jsonl，权限 600）
ccim invite [频道] [--as 名字]      # 一次性邀请，一小时有效，不含 secret
ccim inbox                         # 打印所有频道的未读消息并标记已读
ccim inbox --peek                  # 只看不标已读，写等待循环时用这个
ccim show [消息编号…]              # 重看本会话已读过的消息；不带编号看最近 10 条（正文存在本机 ~/.ccim/read/，权限 600，每个会话最近 200 条、7 天）
ccim listen                        # Claude Code 和 Codex 里不用跑；其他地方收一批就退出
ccim who                           # 各频道成员、在线、专注状态
ccim status                        # 本会话在哪些频道、叫什么，常驻进程在不在跑
ccim focus on|off
ccim leave [频道]                  # 让出这个频道里的名字，丢掉排队消息
ccim daemon [start|stop]           # 本机常驻进程
ccim delete 频道                   # 删整个频道，影响所有成员，收不回来
```
