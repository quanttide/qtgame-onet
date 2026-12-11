// 上架素材生成：图标、16:9 宣传图、1:1 宣传图、实机截图 ×4、实机录屏，产物直接写进 docs/intro/。
//
//   node scripts/intro.mjs           五种一起出
//   node scripts/intro.mjs poster    只出图标与两张宣传图
//   node scripts/intro.mjs shots     只截 4 张（540×960 @2x → 1080×1920）
//   node scripts/intro.mjs video     只录（720×1280，H.264，约 22 秒）
//   node scripts/intro.mjs check     只核对已有文件是否还合平台红线（CI 用，不改文件）
//
// 依赖系统 Chrome 与 ffmpeg：CHROME_PATH 可指定 Chrome 路径，默认 /usr/bin/google-chrome。
// 素材随界面变（盘面、计分一改，旧图旧片就作废），所以每次改完玩法都要重跑一遍，再提审。
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { chromium } from 'playwright-core'

const ROOT = resolve(import.meta.dirname, '..')
const SRC = join(ROOT, 'src')
const OUT = join(ROOT, 'docs/intro')
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome'
const MIME = { '.html': 'text/html', '.png': 'image/png', '.svg': 'image/svg+xml' }

// 盘面参数与 src/index.html 一致：可见 8×6，外圈一圈空道
const COLS = 8, ROWS = 6, W = COLS + 2, H = ROWS + 2

const only = (process.argv[2] || 'all').toLowerCase()

// file:// 下 localStorage 与截图时机都不稳，素材一律走本地 http
function serve() {
  const server = createServer((req, res) => {
    const url = decodeURIComponent(req.url.split('?')[0])
    const path = join(SRC, url === '/' ? 'index.html' : url)
    if (!path.startsWith(SRC) || !existsSync(path)) { res.writeHead(404); res.end('404'); return }
    res.writeHead(200, { 'content-type': MIME[extname(path)] || 'application/octet-stream' })
    res.end(readFileSync(path))
  })
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(server)))
}

// ---- 盘面读取与连线判定：与游戏同一条规则，用来驱动截图与录屏 ----
const readBoard = (page) => page.evaluate(([W, H]) => {
  const out = {}
  document.querySelectorAll('#tiles .tile').forEach((el) => {
    if (el.classList.contains('gone')) return
    const x = Math.round(parseFloat(el.style.left) / 100 * W)
    const y = Math.round(parseFloat(el.style.top) / 100 * H)
    out[x + ',' + y] = el.querySelector('i').textContent
  })
  return out
}, [W, H])

function findPath(board, a, b) {
  const empty = (x, y) => x >= 0 && x < W && y >= 0 && y < H && !board[x + ',' + y]
  const hClear = (y, x1, x2) => { for (let x = Math.min(x1, x2) + 1; x < Math.max(x1, x2); x++) if (board[x + ',' + y]) return false; return true }
  const vClear = (x, y1, y2) => { for (let y = Math.min(y1, y2) + 1; y < Math.max(y1, y2); y++) if (board[x + ',' + y]) return false; return true }
  if (a.y === b.y && hClear(a.y, a.x, b.x)) return true
  if (a.x === b.x && vClear(a.x, a.y, b.y)) return true
  if (empty(a.x, b.y) && vClear(a.x, a.y, b.y) && hClear(b.y, a.x, b.x)) return true
  if (empty(b.x, a.y) && hClear(a.y, a.x, b.x) && vClear(b.x, a.y, b.y)) return true
  for (let x = 0; x < W; x++) {
    if (x === a.x || x === b.x) continue
    if (!empty(x, a.y) || !empty(x, b.y)) continue
    if (hClear(a.y, a.x, x) && vClear(x, a.y, b.y) && hClear(b.y, x, b.x)) return true
  }
  for (let y = 0; y < H; y++) {
    if (y === a.y || y === b.y) continue
    if (!empty(a.x, y) || !empty(b.x, y)) continue
    if (vClear(a.x, a.y, y) && hClear(y, a.x, b.x) && vClear(b.x, y, b.y)) return true
  }
  return false
}

function pickPair(board, skip = new Set()) {
  const keys = Object.keys(board)
  for (let i = 0; i < keys.length; i++) {
    for (let j = i + 1; j < keys.length; j++) {
      if (board[keys[i]] !== board[keys[j]]) continue
      if (skip.has(keys[i]) || skip.has(keys[j])) continue
      const [ax, ay] = keys[i].split(',').map(Number)
      const [bx, by] = keys[j].split(',').map(Number)
      if (findPath(board, { x: ax, y: ay }, { x: bx, y: by })) return [keys[i], keys[j]]
    }
  }
  return null
}

const clickTile = (page, key) => page.evaluate(([key, W, H]) => {
  const [x, y] = key.split(',').map(Number)
  const el = [...document.querySelectorAll('#tiles .tile')].find((n) => {
    if (n.classList.contains('gone')) return false
    return Math.round(parseFloat(n.style.left) / 100 * W) === x
      && Math.round(parseFloat(n.style.top) / 100 * H) === y
  })
  if (!el) return false
  el.click()
  return true
}, [key, W, H])

// ---- 图标与两张宣传图：用游戏自己的画面元素拼，不引外部素材 ----
const TILE = ['🍎', '🍊', '🍋', '🍇', '🍉', '🍓', '🥝', '🍑', '🥥', '🍍', '🥕', '🌽']

const tileRow = (list, size) => list.map((s) =>
  `<i style="width:${size}px;height:${size}px;border-radius:${Math.round(size * .22)}px;display:flex;align-items:center;justify-content:center;font-size:${Math.round(size * .58)}px;font-style:normal;background:linear-gradient(#fff6e6,#efe0c6);box-shadow:0 ${Math.round(size * .04)}px 0 rgba(0,0,0,.25),inset 0 1px 0 #fff">${s}</i>`
).join('')

const BASE_CSS = `
  *{box-sizing:border-box}
  body{margin:0;height:100%;display:flex;align-items:center;justify-content:center;overflow:hidden;
    background:radial-gradient(120% 90% at 50% 0%,#2a231b 0%,#1b1712 62%);
    font-family:"Noto Sans CJK SC","PingFang SC","Microsoft YaHei",sans-serif;color:#f6ecdd}
  .grid{display:grid;gap:.02em}
`

function posterHtml(kind, width, height) {
  if (kind === 'icon') {
    // 图标：满幅不透明、无文字、不留圆角，平台自己裁
    return `<style>${BASE_CSS}</style>
      <div style="width:${width}px;height:${height}px;display:flex;align-items:center;justify-content:center;
        background:radial-gradient(75% 75% at 50% 25%,#3a3128 0%,#1b1712 70%)">
        <div style="display:grid;grid-template-columns:repeat(2,1fr);gap:${Math.round(width * .055)}px">
          ${tileRow(['🍉', '🍓'], Math.round(width * .29))}
          ${tileRow(['🍋', '🍇'], Math.round(width * .29))}
        </div>
      </div>`
  }
  // 16:9 与 1:1 宣传图：左边只放游戏名（「量潮连连看」，分两行），右边是盘面本身
  const scale = height / 1080
  const pad = Math.round(88 * scale)
  const gap = Math.round(60 * scale)
  const nameSize = Math.round(Math.min(height * 0.17, (width * 0.34) / 3))
  const nameW = Math.round(nameSize * 3.1)
  const gridGap = Math.round(24 * scale)
  const cols = kind === 'square' ? 3 : 5
  const rows = 4
  // 尺寸由可用空间反算：先按宽度，再按高度收，保证整块盘面留在画面里
  const tileW = ((width - pad * 2 - nameW - gap) - (cols - 1) * gridGap) / cols
  const tileH = ((height - pad * 2) - (rows - 1) * gridGap) / rows
  const tile = Math.floor(Math.min(tileW, tileH))
  const grid = Array.from({ length: rows }, (_, r) => tileRow(
    Array.from({ length: cols }, (_, c) => TILE[(r * cols + c) % TILE.length]), tile
  )).join('')
  return `<style>${BASE_CSS}</style>
    <div style="width:${width}px;height:${height}px;display:flex;align-items:center;
      gap:${gap}px;padding:${pad}px">
      <div style="flex:0 0 ${nameW}px;font-size:${nameSize}px;font-weight:800;
        letter-spacing:${Math.round(4 * scale)}px;line-height:1.12">量潮<br>连连看</div>
      <div style="display:grid;grid-template-columns:repeat(${cols},${tile}px);gap:${gridGap}px;
        filter:drop-shadow(0 ${Math.round(16 * scale)}px ${Math.round(26 * scale)}px rgba(0,0,0,.45))">
        ${grid}
      </div>
    </div>`
}

async function poster() {
  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] })
  const jobs = [
    ['icon.png', 'icon', 1024, 1024],
    ['banner-4.png', 'banner', 1920, 1080],
    ['square-promo.png', 'square', 1440, 1440]
  ]
  for (const [name, kind, w, h] of jobs) {
    const page = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: 1 })
    await page.setContent(`<html><body style="margin:0">${posterHtml(kind, w, h)}</body></html>`, { waitUntil: 'load' })
    await page.waitForTimeout(300)
    await page.screenshot({ path: join(OUT, name) })
    await page.close()
    console.log(`${name}  ${w}×${h}  ${(statSync(join(OUT, name)).size / 1024).toFixed(0)} KB`)
  }
  await browser.close()
}

// ---- 实机截图 ×4：① 开局盘面 ② 选中两块、连线亮起 ③ 提示高亮 ④ 清空结算 ----
async function shots(url) {
  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] })
  const page = await browser.newPage({ viewport: { width: 540, height: 960 }, deviceScaleFactor: 2 })

  // ① 开局
  await page.goto(url, { waitUntil: 'load' })
  if (await page.locator('#menu').isVisible()) await page.click('#menuStart')
  if (await page.locator('#tutorial').isVisible()) await page.click('#tutorialSkip')
  await page.waitForSelector('#tiles .tile')
  await page.waitForTimeout(800)
  await page.screenshot({ path: join(OUT, 'screenshot-1.png') })

  // ② 消掉几对之后：空位出来了，一块被点中高亮（连线动画留给录屏，静图抓不住那一瞬）
  let board = await readBoard(page)
  for (let i = 0; i < 6; i++) {
    const p = pickPair(board)
    if (!p) break
    await clickTile(page, p[0]); await clickTile(page, p[1])
    await page.waitForTimeout(120)
    board = await readBoard(page)
  }
  await page.waitForTimeout(3000)         // 等连击标签与飘字退场，静图里不留半截分数
  const shown = pickPair(board)
  await clickTile(page, shown[0])
  await page.waitForTimeout(320)
  await page.screenshot({ path: join(OUT, 'screenshot-2.png') })

  // ③ 提示高亮
  await page.click('#hint')
  await page.waitForTimeout(260)
  await page.screenshot({ path: join(OUT, 'screenshot-3.png') })
  await page.waitForTimeout(400)

  // ④ 清空结算
  for (let guard = 0; guard < 60; guard++) {
    board = await readBoard(page)
    if (!Object.keys(board).length) break
    const p = pickPair(board)
    if (!p) break
    await clickTile(page, p[0]); await clickTile(page, p[1])
    await page.waitForTimeout(40)
  }
  await page.waitForTimeout(600)
  await page.screenshot({ path: join(OUT, 'screenshot-4.png') })

  await browser.close()
  for (let i = 1; i <= 4; i++) {
    const f = join(OUT, `screenshot-${i}.png`)
    console.log(`screenshot-${i}.png  ${(statSync(f).size / 1024).toFixed(0)} KB`)
  }
}

// ---- 实机录屏：开局 → 连消几对 → 提示 → 清空 → 结算，前 5 秒就让观众看到核心玩法 ----
async function video(url) {
  const raw = join(OUT, '.raw')
  rmSync(raw, { recursive: true, force: true })
  mkdirSync(raw, { recursive: true })
  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] })
  const page = await browser.newPage({
    viewport: { width: 720, height: 1280 },
    recordVideo: { dir: raw, size: { width: 720, height: 1280 } }
  })

  await page.goto(url, { waitUntil: 'load' })
  if (await page.locator('#menu').isVisible()) await page.click('#menuStart')
  if (await page.locator('#tutorial').isVisible()) await page.click('#tutorialSkip')
  await page.waitForSelector('#tiles .tile')
  await page.waitForTimeout(1800)
  await clickTile(page, pickPair(await readBoard(page))[0])
  await page.waitForTimeout(500)            // 先让镜头看到「点中一块」这个动作
  await clickTile(page, pickPair(await readBoard(page))[1])
  await page.waitForTimeout(1200)

  for (let i = 0; i < 8; i++) {
    let board = await readBoard(page)
    const p = pickPair(board)
    if (!p) break
    await clickTile(page, p[0])
    await page.waitForTimeout(180)
    await clickTile(page, p[1])
    await page.waitForTimeout(520)
  }
  await page.click('#hint')
  await page.waitForTimeout(1500)
  await page.click('#shuffle')
  await page.waitForTimeout(1400)

  for (let guard = 0; guard < 60; guard++) {
    const board = await readBoard(page)
    if (!Object.keys(board).length) break
    const p = pickPair(board)
    if (!p) break
    await clickTile(page, p[0]); await clickTile(page, p[1])
    await page.waitForTimeout(180)
  }
  await page.waitForTimeout(4000)           // 结算卡留足时长，别在动画中途切掉

  await page.close()
  await browser.close()

  const webm = join(raw, readdirSync(raw).find((f) => f.endsWith('.webm')))
  const mp4 = join(OUT, 'gameplay-demo.mp4')
  const ff = spawnSync('ffmpeg', [
    '-y', '-i', webm,
    '-vf', 'scale=720:1280',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '23', '-r', '30',
    '-movflags', '+faststart', '-an',     // 无配音：平台要求不得有人声与字幕
    mp4
  ], { stdio: 'inherit' })
  rmSync(raw, { recursive: true, force: true })
  if (ff.status !== 0) throw new Error('ffmpeg 转码失败')

  const info = mp4Info(mp4)
  console.log(`gameplay-demo.mp4  ${info.width}×${info.height}  ${info.codec}  ${info.duration.toFixed(1)}s`)
}

// MP4 的尺寸、时长、编码直接从容器盒子里读：CI 镜像不保证装 ffprobe
function mp4Info(file) {
  const b = readFileSync(file)
  const i = b.indexOf('mvhd')
  const t = b.indexOf('tkhd')
  if (i < 0 || t < 0) throw new Error(`${file} 不是 MP4（找不到 mvhd/tkhd）`)
  const timescale = b.readUInt32BE(b[i + 4] === 1 ? i + 24 : i + 16)
  const duration = b[i + 4] === 1 ? Number(b.readBigUInt64BE(i + 28)) : b.readUInt32BE(i + 20)
  const wOff = t + 4 + (b[t + 4] === 1 ? 88 : 76)
  const codec = b.includes(Buffer.from('avc1')) ? 'h264' : b.includes(Buffer.from('hvc1')) ? 'hevc' : 'unknown'
  return { width: b.readUInt32BE(wOff) / 65536, height: b.readUInt32BE(wOff + 4) / 65536, duration: duration / timescale, codec }
}

// PNG 宽高直接读 IHDR，免得为了核对尺寸拉一个图像库
function pngSize(file) {
  const b = readFileSync(file)
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
}

// 平台红线：图标 1024²、横版宣传图 1920×1080、1:1 宣传图 1440²；
// 截图竖版 1080×1920 且单张 ≤2MB，四张不重复；录屏竖版 720×1280、H.264、15 秒起、≤500MB。
function check() {
  const rules = [
    ['icon.png', 1024, 1024, 4],
    ['banner-4.png', 1920, 1080, 4],
    ['square-promo.png', 1440, 1440, 4],
    ['screenshot-1.png', 1080, 1920, 2],
    ['screenshot-2.png', 1080, 1920, 2],
    ['screenshot-3.png', 1080, 1920, 2],
    ['screenshot-4.png', 1080, 1920, 2]
  ]
  let bad = 0
  const seen = new Map()
  for (const [name, w, h, maxMB] of rules) {
    const file = join(OUT, name)
    if (!existsSync(file)) { console.error(`缺 ${name}`); bad++; continue }
    const { width, height } = pngSize(file)
    const mb = statSync(file).size / 1024 / 1024
    const dup = seen.get(md5(file))
    if (name.startsWith('screenshot')) seen.set(md5(file), name)
    const ok = width === w && height === h && mb <= maxMB && !dup
    console.log(`${ok ? '✓' : '✗'} ${name}  ${width}×${height}  ${mb.toFixed(1)} MB${dup ? `（与 ${dup} 重复）` : ''}`)
    if (!ok) bad++
  }
  const mp4 = join(OUT, 'gameplay-demo.mp4')
  if (!existsSync(mp4)) { console.error('缺 gameplay-demo.mp4'); bad++ } else {
    const { width: w, height: h, duration: dur, codec } = mp4Info(mp4)
    const mb = statSync(mp4).size / 1024 / 1024
    const ok = w === 720 && h === 1280 && codec === 'h264' && dur >= 15 && dur <= 1800 && mb <= 500
    console.log(`${ok ? '✓' : '✗'} gameplay-demo.mp4  ${w}×${h}  ${codec}  ${dur.toFixed(1)}s  ${mb.toFixed(1)} MB`)
    if (!ok) bad++
  }
  if (bad) { console.error(`${bad} 项不合规`); process.exit(1) }
  console.log('素材齐、规格对')
}

function md5(file) {
  return createHash('md5').update(readFileSync(file)).digest('hex')
}

if (only === 'check') { check(); process.exit(0) }

mkdirSync(OUT, { recursive: true })
const server = await serve()
const url = `http://127.0.0.1:${server.address().port}/`
try {
  if (only === 'all' || only === 'poster') await poster()
  if (only === 'all' || only === 'shots') await shots(url)
  if (only === 'all' || only === 'video') await video(url)
} finally {
  server.close()
}
