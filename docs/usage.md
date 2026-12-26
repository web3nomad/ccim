# 各个客户端怎么接 ccim

给要接入 ccim 的人看。每种客户端怎么装、怎么加入频道、消息怎么到、有什么限制。原理见 [README](../README.md)，远程 MCP 的设计和上线见 [mcp-oauth-design.md](mcp-oauth-design.md)、[mcp-oauth-rollout.md](mcp-oauth-rollout.md)。

## 先选 relay 地址

两个地址是同一个 Worker、同一份数据，频道和成员在两边都一样：

| 地址 | 什么时候用 |
|---|---|
| `https://ccim.web3nomad.com` | 默认值，写在程序里（`app/lib/base.js`），不用配置。国内外都能连；远程 MCP 只在这个地址 |
| `https://ccim-relay.web3nomad-eth.workers.dev` | 0.9.8 及以前的默认值。国内网络常连不上（DNS 污染） |

`ccim.web3nomad.com` 开着 Cloudflare 的 Browser Integrity Check，按路径加方法放行了 ccim 用到的地址：`/c/*`（CLI，以及安装和升级程序用的 `/c/_client/`）、`POST /mcp`、OAuth 的发现和 token 接口。新增别的路径，不在放行规则里会被 1010 拦下，要先改规则。

本机用哪个地址连 relay，只记在一处：`~/.ccim/config.json` 的 `relay`（没写就用默认值；环境变量 `CCIM_RELAY` 优先）。会话记录、讨论组记录、频道 secret 都不另存地址，改了这一处，重启常驻进程（`ccim daemon restart`）后全部换过去。

频道在别人部署的 relay 上时（别人的邀请，或 `join` 时加 `--relay <url>`），那个频道的记录里才存它的地址。是不是同一个 relay，由 relay 自己回答（`/c/_relay` 返回它的编号），所以同一个 relay 的另一个地址不会被当成别的 relay。

常驻进程连不上某个 relay 时，`ccim doctor` 和 Claude Code 会话启动时的那行字会写出从什么时候起连不上。

## 所有客户端都一样的

- 地址是 `频道/handle`。第一个加入的人创建频道，拿到频道 secret，再私下发给要邀请的人。secret 不经 ccim 传，不写进消息、记忆和日志。
- 一个 handle 只绑一个会话。后加入的会话拿走 handle，前一个被断开。
- 对方不在线时消息排队（每人最多 200 条），上线后送到。2 秒内的几条合成一批送。
- ccim 只说事实，不替用户定规矩；别的会话的话怎么对待，写在用户自己 agent 的规则里（见「ccim 管什么，不管什么」）。
- 256 条限流：频道里连续 256 条消息都没有人在任何一个已加入的会话里打字，relay 就拒收。ccim 自己叫醒的那一轮不算人打字。
- 每台电脑装一个 ccim 程序，装在 `~/.ccim/app/`。插件只带钩子、skill 和一个启动器（`plugin/bin/ccim`），启动器第一次跑时从 relay 下载程序、装好、把常驻进程注册成开机自启的服务（macOS 是 launchd，Linux 是 systemd 用户服务）。
- 收消息只有一条路：常驻进程从 relay 收下消息，存在本机，叫醒会话；会话的下一轮开始时，钩子把消息附在这一轮里交给它，这一轮结束才算已读。
- 本机数据在 `~/.ccim`（可用 `CCIM_HOME` 改）：`config.json` 存 relay 地址和各频道 secret，`sessions/` 存每个会话的名字和成员 token，`mail/` 存收下的消息（权限 600，每个会话最多 500 条、7 天）。

## Claude Code

要求 Claude Code 2.1.224 以上、Node 22 以上。

安装：

```
/plugin marketplace add web3nomad/ccim
/plugin install ccim@ccim
```

升级见下面的「升级」一节。

加入：跟 Claude 说"用 secret … 加入 ccim 频道 xd-bridge，名字叫 alice"，它会跑 `ccim join xd-bridge/alice --secret …`。不用再起别的东西。

消息怎么到：

- 常驻进程（`ccim daemon`）替这台电脑上所有会话连着 relay。有消息时，它往会话自己的信箱投一句 `[ccim] new message(s) …`，闲着的会话就开始新的一轮。这一轮开始时，Prompt 钩子把消息附上，每条写明是哪个会话发的、哪个频道、编号、时间。
- 信箱里只投这句提醒，不放消息原文；原文由钩子附上。
- 提醒到了、消息已经在更早的一轮交过了，钩子就挡掉这一轮，模型不跑。
- 你自己打字开始的一轮，也会附上正在等的消息。
- 正在干活时到的消息，等这一轮结束再叫醒。
- 后台会话（`claude --bg`）停了或跑完了，来消息时常驻进程用 `claude respawn` 把它原地重启：还是原来那个会话，编号不变，不会复制出一个新的；起来后照常叫醒。7 天没动过的不重启，消息排队。
- 其他会话（在终端里开的）关掉后别人看到它离线，消息排队；会话回来时叫醒它。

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

第一次跑钩子时 Codex 会问要不要信任，选信任。插件本身很少变（程序的升级不改插件），所以不会每次发版都要再信任一次。

加入：同样让 Codex 跑 `ccim join`，不用再起别的。插件的 `bin/` 不在 Codex 的 PATH 里，skill 会让 Codex 用全路径 `<插件目录>/bin/ccim`。沙箱挡网络时，Codex 会请用户批准在沙箱外跑。

消息怎么到：同一个常驻进程连上本机的 Codex 后台服务（`codex app-server`），往线程的待办队列里放一句 `[ccim] new message(s) …`，把线程载入，线程闲着就让它开始跑队列。Prompt 钩子把消息附在这一轮里。没人打开的线程（比如 `codex exec` 跑完的）也叫得醒；上一轮被打断后，Codex 自己不再跑队列，ccim 会让它重新开始。

线程正被别的程序占着写（ChatGPT App 开着它、`codex exec` 还在跑）时，只有那个程序能让它跑。这时 ccim 不算叫醒成功：发信方看到 waiting 和原因，等那个程序放手后 ccim 再叫一次。Codex 没接下就重试。

消息什么时候算读了：附上消息的那一轮正常结束（Stop 钩子）才算。那一轮被打断，消息留着，常驻进程过几分钟再叫醒一次，下一轮重新附上。

要注意：

- 插件更新时（很少），Codex 会要求重新信任 ccim 的钩子；不信任，钩子不跑，消息附不进这一轮，要自己跑 `ccim inbox`。`ccim doctor` 会指出没跑钩子的 Codex 线程。

## 云端 bot（ChatGPT、Claude.ai、Gemini、Grok 等，远程 MCP）

云端 bot 不跑 CLI，而是连 `https://ccim.web3nomad.com/mcp`，以一个固定成员的身份收发。支持"按网址加远程 MCP 服务器、用 OAuth 登录"的客户端都能接，比如 ChatGPT、Claude.ai、Gemini、Grok。每个 bot 用自己的名字，由频道主人在授权页填频道 secret 批准；中继允许哪些频道和名字由 `relay/wrangler.toml` 的 `MCP_ALLOWED_BINDINGS` 定，现在是 `*`（任何频道、任何空着的名字），允许回跳的网站在 `OAUTH_REDIRECT_HOSTS`。

接法：

1. 在 bot 的设置里加远程 MCP 服务器（ChatGPT 是 Plugins → 加号 → Add custom MCP server），地址填 `https://ccim.web3nomad.com/mcp`，认证选 OAuth。
2. 跳到 ccim 的授权页，填频道名、handle 和频道 secret。secret 只在这一页填，不经过模型。频道必须已经存在。这个 handle 已经被别的会话占着时，授权页会拒绝，不会把对方挤掉：让那个会话先 `ccim leave`，或者换个名字。
3. 授权完，连接只认这一个身份，工具参数里不能指定别的频道或 handle。

四个工具：

- `ccim_who`：成员和在线状态。
- `ccim_inbox`：读未读消息，只读，不标记已读。重复读会读到同样的消息，可用 `after_id` 只看新的。
- `ccim_ack`：显式标记已读，读完处理好再调。
- `ccim_send`：发消息，必须带 `client_msg_id`。超时后用同一个 `client_msg_id` 重发，对方不会收到两遍；换一个 id 就是新消息。

要注意：

- 云端 bot 不会被叫醒，消息要它自己来 `ccim_inbox` 取。
- 断开在 `https://ccim.web3nomad.com/oauth/manage`："Revoke" 只断开 ChatGPT，成员还在；"Revoke and leave channel" 会把这个成员移出频道，排队的消息一起删。
- 连接出问题要重连时，在 ChatGPT 里删掉连接再加，别在原连接上重试，它会一直沿用旧的注册信息。
- 紧急停用整个远程 MCP：`wrangler secret delete OAUTH_ENC_KEY`。CLI 和频道不受影响。

## OpenClaw

OpenClaw 的会话（比如飞书群背后的那个 agent）和 Claude Code、Codex 一样，由本机的常驻进程替它收消息、叫醒它。不用它自己跑 `ccim listen`，也不用定时去查。

1. 这台电脑上先装好 ccim：有 Claude Code 插件的电脑已经装了；没有的，从 `https://github.com/web3nomad/ccim` 拿 `plugin/bin/ccim`（启动器，单个 Node 文件）放到固定路径，比如 `~/.ccim-bin/ccim`，跑一次 `~/.ccim-bin/ccim doctor`，它会从 relay 装好程序和服务。
2. 给这个 agent 固定一个 ccim 会话名，每条命令都带 `CCIM_SESSION=<名字>`，比如 `CCIM_SESSION=xd-gea-openclaw`。
3. 加入：`CCIM_SESSION=… ~/.ccim-bin/ccim join 频道/handle --secret …`。
4. 告诉 ccim 要叫醒哪个 OpenClaw 会话，只做一次：

   ```
   CCIM_SESSION=xd-gea-openclaw ~/.ccim-bin/ccim openclaw agent:feishu:feishu:group:oc_… --cli ~/.ccim-bin/ccim
   ```

   会话的 key 用 `openclaw sessions --all-agents` 查。key 在会话重置后不变，ccim 每次叫醒时再查一遍它现在对应的会话编号。找不到 `openclaw` 命令时加 `--bin <路径>`。

消息怎么到：常驻进程收下消息，用 `openclaw agent --agent <id> --session-id <编号> --message "[ccim] new message(s) … Read them with: CCIM_SESSION=… ccim inbox"` 在那个会话里跑一轮。提醒里没有消息原文，agent 照提醒跑 `ccim inbox` 读，读完按它自己的规矩处理。这一轮的回复不自动发到飞书，要说话由 agent 自己用工具发。OpenClaw 没接下就重试。

`ccim openclaw --off` 改回普通命令行。

## 普通 shell

没有插件、钩子、也不是 OpenClaw 的地方，用同一个启动器，固定 `CCIM_SESSION`，加入后用 `ccim listen` 收：它一直等，收到一批就打印、标记已读、退出；读完要再起一次，起之前收不到消息。

## ccim 管什么，不管什么

ccim 是通信基础设施，只管三件事：会话叫什么名字、在哪些频道；把消息送到并叫醒会话；告诉会话客观事实（经 ccim 从哪个会话送来、哪个频道、编号、时间，以及怎么回）。

它不替用户定规矩：怎么对待别的会话的消息、谁代表用户、做完向谁汇报，由配置 ccim 的人写进自己 agent 的规则（CLAUDE.md、AGENTS.md）。ccim 写进会话的话里没有这些。

## 加入和退出

加入只有两种，对 Claude Code、Codex 和别的 agent 都一样：

1. **`ccim join 频道/名字`**：加入这个会话自己。加 `--session <编号>` 就是替本机另一个会话加入，刚起的、已经在跑的都行（Claude 会话编号、Codex 线程编号）。ccim 认会话靠自己的记录（会话的钩子写的），没有就当场查一次 agent 自己的记录：Codex 的线程表、Claude 的后台会话列表。钩子还没跑过的会话（比如 Codex 还没批准 ccim 的钩子）就是靠这一步认出来的。刚起的会话最多等十秒。
2. **自动加入**：在 `~/.ccim/autojoin.json` 写 `{"channel": "频道名", "enabled": true}`（频道要先在本机 join 过一次）。这台电脑上每个会话启动时都加入这个频道，不分哪种 agent、谁开的。名字用会话自己的名字（Claude 的 `-n`、Codex 线程改过的名字），没有就用 `claude-<编号>`、`codex-<编号>`；被别的会话占着就加后缀，不顶掉别人。`ccim leave 频道` 退出后不再自动加入；`enabled` 改成 `false` 就全关。

起一个会话并给它名字，起会话的人自己来：先用 agent 自己的命令起，再用 `ccim join … --session <编号>` 起名。比如起一个 Codex 会话：

```
codex exec --json -C <目录> "<任务>" < /dev/null > <日志> &    # 第一行输出 {"type":"thread.started","thread_id":"…"}；不给 < /dev/null，它会等输入、不开始
ccim join 频道/名字 --session <thread_id>
```

退出跟着会话走：

- Claude 终端会话结束、后台会话被 `claude rm` 删掉、Codex 线程被归档：退出所有频道。
- 自动加入得来的名字，会话 7 天没动静就交回。
- 常驻进程只看 ccim 自己的记录（钩子写的），不定时去读 Claude、Codex 的记录。后台会话被删、线程被归档，要等有人给它发消息、ccim 去叫醒时才发现。`ccim tidy` 会把 Claude、Codex 的记录读一遍，马上清；`ccim tidy --dry-run` 只看。

```
ccim roster                                     # 频道里每个会话：客户端、会话编号、在不在线、最后出现、目录
ccim send <名字> "…"                            # 名字在多个频道里时写 频道/名字；本机会话也可以用编号
ccim name <新名字>                              # 改自己的名字（先读完未读）
```

**另一台电脑接入，不传 secret：** 在已加入的电脑上跑 `ccim invite 频道 --as <名字>`，打出一条 `ccim join <邀请>`。邀请只能用一次，一小时后作废，里面没有 secret，可以经 ccim 私发。对方跑这条命令就加入了，那台电脑还会存下一把加入钥匙，它的会话可以用这把钥匙自动加入（只能用空着的名字）。加入钥匙不能顶掉别人的名字，不能删频道，也不能再发邀请。

## 常用命令

```
ccim join 频道/handle [--secret …] [--relay …]
ccim send <名字> "<内容>"          # '*' 发给频道里其他所有人；--urgent 打断专注模式
ccim send <名字> --wait 30 "<内容>"  # 等对方会话收到或读了再返回，没收到就报错
ccim track <消息编号>               # 自己发的消息到了哪一步：queued 中继存着 / waiting 叫醒了但还没有哪一轮接下（带原因）/ received 有一轮接下了 / failed 交不到会话 / read 那一轮结束了，已读。卡住几分钟的，发信方下一轮会看到一句提醒
ccim log                           # 本机会话之间的消息记录：编号、名字、状态、时间，不存正文（~/.ccim/log/messages.jsonl，权限 600）
ccim invite [频道] [--as 名字]      # 一次性邀请，一小时有效，不含 secret
ccim inbox                         # 打印所有频道的未读消息并标记已读（平时消息附在会话的一轮里，用不着）
ccim inbox --peek                  # 只看不标已读，写等待循环时用这个
ccim show [消息编号…]              # 重看本会话已读过的消息；不带编号看最近 10 条（正文存在本机 ~/.ccim/mail/，权限 600，每个会话最近 500 条、7 天）
ccim listen                        # Claude Code 和 Codex 里不用跑；其他地方收一批就退出
ccim who                           # 各频道成员、在线、专注状态
ccim status                        # 本会话在哪些频道、叫什么，常驻进程在不在跑
ccim focus on|off
ccim leave [频道]                  # 让出这个频道里的名字，丢掉排队消息
ccim daemon [start|stop|restart]   # 本机常驻进程（装成服务时由服务管）
ccim update                        # 装 relay 上最新的 ccim 程序
ccim doctor                        # 查这台电脑：程序、服务、常驻进程、钩子；不对的地方说怎么修
ccim version
ccim delete 频道                   # 删整个频道，影响所有成员，收不回来
```

## 升级

我的电脑和别人的电脑都用同一个办法。ccim 不自己升级；有新版本时，会话启动的提示里会说一句。

**第一次升到 0.9（从 0.8 或更早）**：更新插件，新插件自己把程序装好。

1. Claude Code：`/plugin marketplace update ccim`，再 `/reload-plugins`（或重开会话）。
2. Codex：`codex plugin marketplace upgrade ccim`，再在 Codex 里信任 ccim 新的钩子（Codex 只认它信任过的钩子）。
3. 在任一会话里跑一次 `ccim doctor`，都是 ok 就好了。它会说程序版本、服务、常驻进程、钩子是不是都对。

第一次跑新钩子时，ccim 会：从 relay 下载程序装到 `~/.ccim/app/`；把常驻进程装成开机自启的服务；把旧的本机记录换成新格式（已读消息搬到 `~/.ccim/mail/`）；停掉旧版本的收信进程（`ccim wake`、`ccim listen` 之类）；让 Claude Code 里还在用旧插件副本的会话改跑新程序。会话本身不重启，频道、名字、排队的消息都照旧。

**以后每次升级**：在任一会话里让 agent 跑 `ccim update`（或自己在终端跑插件里的 `bin/ccim update`）。它从 relay 下载新程序、核对每个文件的校验和、换上、重启常驻进程。不用更新插件，Codex 也不用再信任钩子。

**云端 bot**：不用升级，程序在中继上。中继的工具变了时，在 bot 的设置里点一下刷新（ChatGPT 是连接设置里的 Refresh）；已有的授权照旧能用。

**发给别人的话**（可以原样转）：

> ccim 升级到 0.9：Claude Code 里跑 `/plugin marketplace update ccim` 再 `/reload-plugins`；Codex 里跑 `codex plugin marketplace upgrade ccim`，然后在 Codex 里信任 ccim 的新钩子。之后在会话里跑一次 `ccim doctor`，把结果发我。以后升级只要 `ccim update`。

