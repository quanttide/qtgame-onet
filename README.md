# qtgame-onet

连连看单页游戏：8×6 的盘面摆着 48 块水果，两块同图之间若能在两次转弯内走通（可以绕到盘外那一圈），就连上一起消掉。一局五关，图案逐关变多、时间逐关收紧，第 2 关起有冰冻块要多敲一下才解封；失败可重试本关、时间到可看广告复活，进度自动存档（TapTap 上另写一份平台云存档）可续玩。零外部依赖，`src/index.html` 一个文件即整局，浏览器直接打开就能玩。

## 当前状态

| 模块 | 状态 |
|------|------|
| 对局（`src/index.html`） | 可玩：一局五关（12/14/16/18/20 种图案、75/66/58/60/65 秒，第 2 关起 3/4/5/6 块冰冻），两折以内连线、提示 3 次、洗牌 3 次、死锁自动洗牌、3 秒连击加分、末段倒计时提醒（阈值随关卡时长收窄）、合成音效与 BGM（各有开关）、最高分本地保存；失败可「重试本关」（回退进关分数/资源）或「再来一局」，时间到还可看广告复活接着打（每关 1 次）；同一关没过多少次都只能在本关重试，不会退回前关；整局存档续玩（盘面/冰冻/时间/分数/资源全存，TapTap 上同时写平台云存档，下次打开选继续或新开） |
| 模式 | 顶栏可切「经典五关 / 无尽模式」（切换会重开一局）：经典保持原五关制；无尽从第 1 关打起，第 6 关起沿用第 5 关的 20 种图案、65 秒、6 块冰冻，不再加码也不通关，时间到才结束。两种模式的最高分与整局存档各记各的 |
| 广告 | 提示/洗牌耗尽后可看广告各 +1（每局每种最多 2 次）；时间不足 15 秒时可看广告 +15 秒续时（每局最多 2 次）；时间到可看广告复活 30 秒（每关 1 次）。按群里「第三关过不去」的反馈加的，零广告仍可通关。TapTap 包走平台激励视频，官网与本地走 3 秒演示位（照 `qtgame-tycoon` 那套）。广告位已审核通过；`selected_space_id` 属账号数据，由 CI 登录后从后台读取并注入包体，不入库 |
| 站点发布 | 已上线 onet.game.quanttide.com：打 tag（`v*`）→ OSS 桶 `qtgame-onet-site` → CDN（见 `.github/workflows/deploy-site.yml`） |
| TapTap 上架 | App 1140579：`V-20261208`、`V-20261208-1`、`V-20261208-2`、`V-20261209` 已上线；v0.3.1 五关版已提审。打 `v*` tag 后 CI 完整走云端：恢复 CLI 登录态 → 上传 H5 包 → 建/复用草稿 → 绑主包 → 预检 → 立即提审，过审后平台自动发布；当前有版本审核中/待上线时跳过。广告位 id 由 CI 登录后从后台读取并注入包体。本机只留 `docs/intro/` 素材生成与一次性登录态配置 |

## 目录结构

```
qtgame-onet/
├── src/index.html              整局游戏（单文件，零外部依赖）
├── scripts/intro.mjs           图标/宣传图/实机截图/实机录屏生成与规格核对
├── scripts/pack-taptap.mjs     打 TapTap H5 包（根下只有一个 qtgame-onet/ 文件夹）
├── tests/playtest.mjs          玩法试玩器：三个水平的机器人打真游戏，出难度与阻力数字
├── docs/intro/                 TapTap 上架素材（规格见该目录 README）
├── .github/workflows/          deploy-site.yml（打 tag 发站 + 出 TapTap 包）
├── AGENTS.md                   AI 协作约定
└── CHANGELOG.md                变更记录
```

广告位 id 属账号数据，不进仓库：本地打包时用 `TAPTAP_REWARDED_AD_UNIT_ID` 传入；CI 登录后用 TapTap CLI 从后台读取 `selected_space_id` 并注入。官网构建保持 `ads:false`，本地双击打开为 3 秒演示位。

## 本地运行

```bash
python3 -m http.server 8080 --directory src
# Windows 上没有 python3 时用：python -m http.server 8080 --directory src
# 打开 http://127.0.0.1:8080/，顶栏切换经典五关 / 无尽模式

npm run playtest        # 玩法试玩器：三个水平的机器人打真游戏，详见 tests/README.md
```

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
