# qtgame-onet

连连看单页游戏：8×6 的盘面摆着 48 块水果，两块同图之间若能在两次转弯内走通（可以绕到盘外那一圈），就连上一起消掉。一局五关，图案逐关变多、冰冻逐关加码（限时见表），第 2 关起有冰冻块要多敲一下才解封；失败可重试本关、时间到可看广告复活，进度自动存档（TapTap 上另写一份平台云存档）可续玩。零外部依赖，`src/index.html` 一个文件即整局，浏览器直接打开就能玩。

在线玩：<https://onet.game.quanttide.com>

<p align="center">
  <img src="docs/intro/screenshot-1.png" width="200" alt="开局满盘">
  <img src="docs/intro/screenshot-2.png" width="200" alt="连消一对">
  <img src="docs/intro/screenshot-3.png" width="200" alt="提示高亮">
  <img src="docs/intro/screenshot-4.png" width="200" alt="清空结算">
</p>

截图从真机对局里出（`node scripts/intro.mjs shots`），规格与重做时机见 `docs/intro/README.md`。

## 玩法规则

**盘面与连线**

- 8 列 × 6 行共 48 块、24 对同图；盘外还有一圈空道，连线允许绕出去。
- 两块同图之间拐弯不超过两次即可消掉，路径上不能压着别的牌。
- 冰封块点第一下只是解封，这一下不算选中；解封后才按普通牌走。
- 连不上时分两种：同图案被挡住会画红色虚线指出挡路的那块、短震一下、浮字「被挡住了」，然后清空选中，下一对要重新点两块；图案不同只浮字「图案不同」并切到后点的那块，不震。

**计分**

| 项 | 数 |
|---|---|
| 每消一对 | +100 |
| 连击 | 上一对消掉后 3 秒内再消，连击数 +1 |
| 连击加成 | 第 n 连每对 +100 + 50 × (n − 1)，单对封顶 +300 |
| 最高分 | 存本地，跨局保留 |

**资源**

- 提示 3 次、洗牌 3 次；连着连着无牌可连时自动洗一次，不占次数也不收费。
- 洗牌只重抽位置，冰封块的数量不变（不白送也不没收）。
- 剩余时间进末段会变色并响一声，提醒阈值取 `min(20 秒, 本关时长 × 30%)`，跟着关卡长度收窄。

**关卡**

| 关 | 图案种类 | 限时 | 冰冻块 |
|---|---|---|---|
| 1 | 12 | 75 秒 | 0 |
| 2 | 14 | 66 秒 | 3 |
| 3 | 16 | 58 秒 | 4 |
| 4 | 18 | 60 秒 | 5 |
| 5 | 20 | 65 秒 | 6 |

时间不是逐关递减：第 3 关最紧，第 4、5 关反而放宽，给破解冰冻留手速。数据在 `src/index.html` 的 `LEVELS` 里，改表即改玩法。

**失败与续玩**

- 时间到判失败：可「重试本关」（分数与资源回退到进关那一刻，重发这一关的牌），也可「再来一局」。
- 时间到还能看广告复活 30 秒，接着当前盘面打，每关 1 次；用掉后这张卡收回。
- 同一关没过多少次都只能在本关重试，不会退回前关。
- 关掉页面时间暂停，下次打开问「继续 / 新开」；失败存档只留关卡与进关快照，下次从第 N 关重来。

## 当前状态

| 模块 | 状态 |
|------|------|
| 对局（`src/index.html`） | 可玩：一局五关，规则与关卡参数见上；合成音效与 BGM（各有开关）；整局存档续玩（盘面/冰冻/时间/分数/资源全存，TapTap 上同时写平台云存档） |
| 界面 | 进页面是开始菜单，点「开始」才进教学或开始计时；「重开」先出确认遮罩，确认前进度不动，「结束」回菜单保留原局可继续。提示/洗牌在棋盘左侧，规则/设置在右侧，底部排「结束／暂停／重开」；暂停、看规则、看设置都停表并盖住棋盘。教学的五项练习在同一个固定盘面里完成，可跳过、可从规则重看，不计时不计分。3/6/9 连消出居中赞语与内嵌语音，服从音效开关与「减少动态效果」 |
| 模式 | 顶栏可切「经典五关 / 无尽模式」（切换会重开一局）：经典保持原五关制；无尽从第 1 关打起，第 6 关起沿用第 5 关的 20 种图案、65 秒、6 块冰冻，不再加码也不通关，时间到才结束。两种模式的最高分各记各的；整局存档仍共用一个槽（`qtgame-onet-save`，本地与云端各一份），切模式会把当前这份档清掉 |
| 广告 | 提示/洗牌耗尽后可看广告各 +1（每局每种最多 2 次）；时间不足 15 秒时可看广告 +15 秒续时（每局最多 2 次）；时间到可看广告复活 30 秒（每关 1 次）。按群里「第三关过不去」的反馈加的，零广告仍可通关。TapTap 包走平台激励视频，官网与本地走 3 秒演示位（照 `qtgame-tycoon` 那套）。广告位已审核通过；`selected_space_id` 属账号数据，由 CI 登录后从后台读取并注入包体，不入库 |
| 站点发布 | 已上线 onet.game.quanttide.com：打 tag（`v*`）→ OSS 桶 `qtgame-onet-site` → CDN（见 `.github/workflows/deploy-site.yml`） |
| TapTap 上架 | App 1140579：`V-20261208`、`V-20261208-1`、`V-20261208-2`、`V-20261209` 已上线；v0.3.1 五关版已提审。打 `v*` tag 后 CI 完整走云端：恢复 CLI 登录态 → 上传 H5 包 → 建/复用草稿 → 绑主包 → 预检 → 立即提审，过审后平台自动发布；当前有版本审核中/待上线时跳过。广告位 id 由 CI 登录后从后台读取并注入包体。本机只留 `docs/intro/` 素材生成与一次性登录态配置 |

## 上手

最快一局：下载仓库，双击 `src/index.html`。没有构建、没有依赖，浏览器打开就是完整对局；音效要等第一次点击之后才出声（浏览器自动播放策略）。

要跑测试与素材脚本，起个本地服务器更稳：

```bash
python3 -m http.server 8080 --directory src
# Windows 上没有 python3 时用：python -m http.server 8080 --directory src
# 打开 http://127.0.0.1:8080/，顶栏切换经典五关 / 无尽模式

npm ci                 # 装 playwright-core，只给素材、试玩器与回归测试用
npm test               # 交互回归：tests/ux.mjs，55 项浏览器用例
npm run playtest       # 玩法试玩器：三个水平的机器人打真游戏，详见 tests/README.md
npm run intro          # 重出图标/宣传图/截图/录屏到 docs/intro/
npm run intro:check    # 只核对素材规格，不动文件（CI 也跑这条）
```

`npm test`、试玩器与素材脚本都要本机有 Chrome（`CHROME_PATH` 可指定），素材脚本还要 ffmpeg。

## 存档与开关

进度全在浏览器本地，键名固定，清站点的存储即等于新号：

| 键 | 内容 |
|---|---|
| `qtgame-onet-save` | 整局存档：关卡、盘面、冰冻、剩余时间、分数、提示/洗牌/广告次数 |
| `qtgame-onet-best` | 最高分 |
| `qtgame-onet-muted` | 音效开关 |
| `qtgame-onet-bgm` | BGM 开关 |
| `qtgame-onet-tutorial-v1` | 教学看过（值为 `1` 时不再自动弹） |

TapTap 运行时额外把整局存档写平台云存档（同名 `qtgame-onet-save`），开机先问云端，与本地按时间戳取新的一份。

广告由 `window.QT_FLAGS` 控制：不注入时 `{ ads: false }`，任何「看广告」按钮都走 3 秒演示位，不拦玩法；TapTap 包由打包脚本注入 `ads: true` 与广告位 id。

## 目录结构

```
qtgame-onet/
├── src/index.html              整局游戏（单文件，零外部依赖）
├── scripts/intro.mjs           图标/宣传图/实机截图/实机录屏生成与规格核对
├── scripts/pack-taptap.mjs     打 TapTap H5 包（根下只有一个 qtgame-onet/ 文件夹）
├── tests/playtest.mjs          玩法试玩器：三个水平的机器人打真游戏，出难度与阻力数字
├── tests/ux.mjs                交互回归：菜单、教学、暂停、受阻反馈、存档恢复（npm test 跑它）
├── tests/README.md             试玩器怎么用、数字怎么读
├── docs/intro/                 TapTap 上架素材（规格见该目录 README）
├── .github/workflows/          deploy-site.yml（打 tag 发站 + 出 TapTap 包）
├── AGENTS.md                   AI 协作约定
├── CHANGELOG.md                变更记录
└── package.json                脚本入口（游戏本体不依赖它）
```

广告位 id 属账号数据，不进仓库：本地打包时用 `TAPTAP_REWARDED_AD_UNIT_ID` 传入；CI 登录后用 TapTap CLI 从后台读取 `selected_space_id` 并注入。官网构建保持 `ads:false`，本地双击打开为 3 秒演示位。

## 发布

打 tag 即可：

```bash
git tag v0.3.1 && git push origin v0.3.1
```

CI 把 `src/index.html` 上传为桶根的 `index.html`、刷新 CDN；TapTap job 接着把包上传、绑定、预检并提审，全程无需本机操作。提审前确认没有版本正在审核中。

TapTap job 需要仓库 secret `TAPTAP_CLI_CONFIG_B64`：本机登录 `taptap-cli auth login` 后，把下面三个文件打成 tar.gz 再 base64 填入，`TAPTAP_CLI_CONFIG_DIR` 指向解压目录即可：

- `~/.local/share/taptap-cli/master.key`
- `~/.local/share/taptap-cli/taptap-auth_*.enc`
- `~/.taptap-cli/taptap.json`（可删掉 `pendingH5Packages`）

登录态过期时重新登录并用同样方式更新 secret；不要提交明文 token 或密钥到仓库。

## 上架 TapTap（本机自检）

```bash
npm ci
node scripts/intro.mjs                  # 出图标、宣传图、实机截图与录屏到 docs/intro/
node scripts/intro.mjs check            # 只核对规格
TAPTAP_REWARDED_AD_UNIT_ID=<广告位id> node scripts/pack-taptap.mjs v0.3.1
```

包体 zip 根下只有一个 `qtgame-onet/` 文件夹、`index.html` 在第一层——这是平台硬要求，不是随手平铺。
上传与提审已由 tag 流水线接管；本机命令只用于自检。上架文案（简介、分类、版本说明）与 `selected_space_id` 同属账号数据，随本地资料走，不入库。

## 许可

仓库里还没有 `LICENSE` 文件。在许可选定之前，按版权默认的「保留所有权利」对待；对外分发（含 TapTap 上架包、宣传素材）以作者授权为准。
