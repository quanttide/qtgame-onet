#!/usr/bin/env node
// 玩法试玩器：让三个水平的机器人去打真的游戏，出通关率、分关通过率、局时、连击与阻力数字，
// 对照红线判断这一版「好不好玩」。只读 src/index.html，不改游戏本体。
//
//   node tests/playtest.mjs                 每个水平打 3 局（约 10 分钟）
//   node tests/playtest.mjs --runs 5        每个水平打 5 局
//   node tests/playtest.mjs --persona 普通   只打一个水平
//   node tests/playtest.mjs --json          出机器可读的汇总
//
// 依赖：devDependencies 里的 playwright-core 与系统 Chrome（同 scripts/intro.mjs）。
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const GAME = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'index.html')
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome'
const W = 10, H = 8                      // 盘面含外圈一圈空道
const LEVEL_COUNT = 5                    // 关卡数，与 src/index.html 的 LEVELS 一致

// 三个水平：反应时间（毫秒）与点错概率，覆盖「高手 / 一般 / 慢手」
const PERSONAS = [
  { name: '快手', delay: 120, mistake: 0.00, note: '反应 0.12 秒，不点错' },
  { name: '普通', delay: 350, mistake: 0.05, note: '反应 0.35 秒，5% 点错' },
  { name: '慢手', delay: 700, mistake: 0.12, note: '反应 0.70 秒，12% 点错' },
]

const args = process.argv.slice(2)
const opt = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d }
const RUNS = Math.max(1, Number(opt('runs', 3)) || 3)
const ONLY = opt('persona', null)
const AS_JSON = args.includes('--json')
const LOOK = Math.max(4, Number(opt('look', 10)) || 10)   // 每「看一眼」只扫这么多块，模拟人眼而不是全盘秒解

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const pct = (n, d) => (d ? Math.round((n / d) * 100) : 0)

// ---------- 页面读取 ----------

const state = (page) => page.evaluate(() => ({
  over: document.querySelector('.over').classList.contains('on'),
  title: document.getElementById('overTitle').textContent,
  left: document.getElementById('left').textContent,
  timeSec: parseInt(document.getElementById('time').textContent, 10) || 0,
  combo: document.getElementById('scoreLabel').textContent,
  score: parseInt(document.getElementById('score').textContent, 10) || 0,
  hints: parseInt(document.getElementById('hintLeft').textContent, 10) || 0,
  shuffles: parseInt(document.getElementById('shuffleLeft').textContent, 10) || 0,
}))

const readBoard = (page) => page.evaluate(([w, h]) => {
  const out = []
  document.querySelectorAll('#tiles .tile').forEach((el) => {
    if (el.classList.contains('gone')) return
    out.push({
      x: Math.round((parseFloat(el.style.left) / 100) * w),
      y: Math.round((parseFloat(el.style.top) / 100) * h),
      sym: el.getAttribute('aria-label'),
      frozen: el.classList.contains('frozen'),
      on: el.classList.contains('on'),
    })
  })
  return out
}, [W, H])

const tileAt = (page, x, y) => page.evaluate(([x, y, w, h]) => {
  const el = [...document.querySelectorAll('#tiles .tile')].find((e) =>
    Math.round((parseFloat(e.style.left) / 100) * w) === x &&
    Math.round((parseFloat(e.style.top) / 100) * h) === y && !e.classList.contains('gone'))
  return el ? { on: el.classList.contains('on'), frozen: el.classList.contains('frozen') } : null
}, [x, y, W, H])

const clickTile = (page, x, y) => page.evaluate(([x, y, w, h]) => {
  const el = [...document.querySelectorAll('#tiles .tile')].find((e) =>
    Math.round((parseFloat(e.style.left) / 100) * w) === x &&
    Math.round((parseFloat(e.style.top) / 100) * h) === y && !e.classList.contains('gone'))
  if (el) el.click()
}, [x, y, W, H])

// ---------- 连线判定：与游戏里的两折/绕盘外规则同款 ----------

function findPair(cands, board = cands) {
  const occ = new Set(board.map((t) => t.x + ',' + t.y))
  const empty = (x, y) => x >= 0 && x < W && y >= 0 && y < H && !occ.has(x + ',' + y)
  const hClear = (y, x1, x2) => {
    for (let x = Math.min(x1, x2) + 1; x < Math.max(x1, x2); x++) if (occ.has(x + ',' + y)) return false
    return true
  }
  const vClear = (x, y1, y2) => {
    for (let y = Math.min(y1, y2) + 1; y < Math.max(y1, y2); y++) if (occ.has(x + ',' + y)) return false
    return true
  }
  const ok = (a, c) => {
    if (a.y === c.y && hClear(a.y, a.x, c.x)) return true
    if (a.x === c.x && vClear(a.x, a.y, c.y)) return true
    if (empty(a.x, c.y) && vClear(a.x, a.y, c.y) && hClear(c.y, a.x, c.x)) return true
    if (empty(c.x, a.y) && hClear(a.y, a.x, c.x) && vClear(c.x, a.y, c.y)) return true
    for (let x = 0; x < W; x++) {
      if (x === a.x || x === c.x || !empty(x, a.y) || !empty(x, c.y)) continue
      if (hClear(a.y, a.x, x) && vClear(x, a.y, c.y) && hClear(c.y, x, c.x)) return true
    }
    for (let y = 0; y < H; y++) {
      if (y === a.y || y === c.y || !empty(a.x, y) || !empty(c.x, y)) continue
      if (vClear(a.x, a.y, y) && hClear(y, a.x, c.x) && vClear(c.x, y, c.y)) return true
    }
    return false
  }
  for (let i = 0; i < cands.length; i++)
    for (let j = i + 1; j < cands.length; j++)
      if (cands[i].sym === cands[j].sym && ok(cands[i], cands[j])) return [cands[i], cands[j]]
  return null
}

// ---------- 一局 ----------

async function playRun(browser, url, persona) {
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()) })
  const m = {
    won: false, levelsCleared: 0, levelTimes: [], levelSlack: [], levelTotals: [], levelTotal: 0,
    maxCombo: 1, score: 0, looks: 0, pairs: 0,
    iceTaps: 0, mistakeTaps: 0, autoShuffles: 0, hintsUsed: 0, shufflesUsed: 0,
    deadEnds: 0, wallSec: 0, errors,
  }

  try {
    await page.goto(url)
    if (await page.locator('#menu').isVisible()) await page.click('#menuStart')
    if (await page.locator('#tutorial').isVisible()) await page.click('#tutorialSkip')
    await page.mouse.click(2, 2)                 // 首次交互才允许出声
    // 失败存档或结算卡：先进入重开遮罩，再明确开始，保证每局从第一关干净开始。
    if (await page.locator('#over').evaluate((e) => e.classList.contains('on'))) {
      await page.click('#restart')
      await page.click('#menuStart')
      if (await page.locator('#tutorial').isVisible()) await page.click('#tutorialSkip')
    }
    const started = Date.now()
    let levelStart = started
    let guard = 0

    while (guard++ < 8000) {
      const st = await state(page)
      if (!m.levelTotal && !st.over) { m.levelTotal = st.timeSec; m.levelTotals.push(st.timeSec) }   // 进关时先记下这关给多少秒
      if (st.over) {
        if (/关全清/.test(st.title)) { m.won = true; m.score = st.score; m.levelTimes.push(sec(Date.now() - levelStart)); m.levelSlack.push(st.timeSec); break }
        if (st.title === '时间到！') { m.score = st.score; break }
        m.levelsCleared++                        // 「第 N 关完成」
        m.levelTimes.push(sec(Date.now() - levelStart))
        m.levelSlack.push(st.timeSec)            // 过关时还剩多少秒：时间余量越厚，这关越松
        await page.click('#again')
        await sleep(160)
        m.levelTotal = 0
        levelStart = Date.now()
        continue
      }

      const tiles = await readBoard(page)
      if (!tiles.length) { await sleep(200); continue }
      const full = findPair(tiles)

      if (!full) {                               // 没得连：先看是不是死锁自动洗了牌
        m.deadEnds++
        const before = sig(tiles)
        await sleep(360)
        const after = sig(await readBoard(page))
        if (before !== after) { m.autoShuffles++; continue }
        const s2 = await state(page)
        if (s2.shuffles > 0) { await page.click('#shuffle'); m.shufflesUsed++; await sleep(160); continue }
        if (s2.hints > 0) { await page.click('#hint'); m.hintsUsed++; await sleep(160); continue }
        await sleep(300)
        continue
      }

      // 每看一眼只扫 LOOK 块：候选取自这一眼，但路径按全盘判，不给自己开视野差的便宜
      const seen = shuffleArr([...tiles]).slice(0, LOOK)
      const pair = findPair(seen, tiles)
      if (!pair) {
        m.looks++
        await sleep(Math.max(60, persona.delay))
        continue
      }
      m.looks++

      if (Math.random() < persona.mistake) {      // 手误：点一块计划外的
        const victim = tiles[Math.floor(Math.random() * tiles.length)]
        await clickTile(page, victim.x, victim.y)
        m.mistakeTaps++
        await sleep(Math.max(80, persona.delay / 2))
        continue
      }

      await act(page, pair[0], persona, m)
      await act(page, pair[1], persona, m)
      m.pairs++                                   // 两下点完才算真消了一对
      const s3 = await state(page)
      const c = /×(\d+)/.exec(s3.combo)
      if (c && +c[1] > m.maxCombo) m.maxCombo = +c[1]
      await sleep(Math.max(40, persona.delay / 2))
    }
    m.wallSec = sec(Date.now() - started)
  } finally {
    await page.close()
  }
  return m
}

// 点到真被选中为止：冰封的块第一下只敲冰，所以最多点两下
async function act(page, t, persona, m) {
  for (let i = 0; i < 3; i++) {
    const info = await tileAt(page, t.x, t.y)
    if (!info || info.on) return
    if (info.frozen) m.iceTaps++
    await clickTile(page, t.x, t.y)
    await sleep(Math.max(40, persona.delay / 2))
  }
}

const sec = (ms) => Math.round(ms / 100) / 10
const sig = (tiles) => tiles.map((t) => `${t.x},${t.y}:${t.sym}`).sort().join('|')
const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0)
const shuffleArr = (a) => {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]] }
  return a
}

// ---------- 本地起服务，只喂一个 index.html ----------

async function serve() {
  const html = await readFile(GAME)
  const srv = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(html)
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${srv.address().port}/`, close: () => srv.close() }
}

// ---------- 汇总与红线 ----------

function verdict(rows) {
  const by = Object.fromEntries(rows.map((r) => [r.name, r]))
  const out = []
  const line = (ok, text) => out.push({ ok, text })

  const fast = by['快手'], mid = by['普通'], slow = by['慢手']
  if (mid) {
    line(mid.winRate >= 60,
      `普通玩家通关率 ${mid.winRate}%（红线 ≥60%，一般人得赢得下）${mid.winRate < 60 ? '：劝退' : ''}`)
    const dur = avg(mid.levelTimes) * LEVEL_COUNT
    line(dur >= 60 && dur <= 300, `普通玩家一局约 ${Math.round(dur)} 秒（红线 60–300 秒）`)
    const last = LEVEL_COUNT - 1
    const drop = mid.levelRate[last] < mid.levelRate[0] * 0.85
    line(drop, `普通玩家分关通过率 L1 ${mid.levelRate[0]}% → L${LEVEL_COUNT} ${mid.levelRate[last]}%${drop ? '' : '：各关几乎一样，难度递进没起作用'}`)
    // 余量线：机器人是快玩家的下限，压到 50% 以下真人就没活路了——只看逐关收紧、末关够紧
    const slack = mid.slackPct
    let ramp = true
    for (let i = 1; i < slack.length; i++) if (!(slack[i - 1] > slack[i])) ramp = false
    line(ramp && slack[last] <= 50,
      `普通玩家过关余量 ${slack.map((s, i) => 'L' + (i + 1) + ' 剩 ' + s + '%').join(' → ')}（红线：逐关递减且末关 ≤50%）${ramp ? '' : '：没有递减，难度递进没起作用'}`)
    line(mid.autoShuffles < 2, `普通玩家每局死锁自动洗牌 ${mid.autoShuffles.toFixed(1)} 次（红线 <2，多了就是老在卡盘）`)
    line(mid.hintsUsed + mid.shufflesUsed <= 2,
      `普通玩家每局用掉提示 ${mid.hintsUsed.toFixed(1)} + 洗牌 ${mid.shufflesUsed.toFixed(1)} 次（红线合计 ≤2，次次见底说明太难）`)
  }
  if (fast) line(fast.winRate >= 60, `快手通关率 ${fast.winRate}%（红线 ≥60%，高手得赢得了）`)
  if (slow) line(slow.winRate <= 90, `慢手通关率 ${slow.winRate}%（红线 ≤90%，不该闭眼过）`)
  return out
}

// ---------- 主流程 ----------

const { url, close } = await serve()
const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] })
const rows = []
try {
  for (const persona of PERSONAS) {
    if (ONLY && persona.name !== ONLY) continue
    const runs = []
    process.stderr.write(`▶ ${persona.name}（${persona.note}）× ${RUNS} 局\n`)
    for (let i = 0; i < RUNS; i++) {
      const m = await playRun(browser, url, persona)
      runs.push(m)
      process.stderr.write(`  第 ${i + 1} 局：${m.won ? '全关清空' : `停在 ${m.levelsCleared + 1} 关`}，${m.wallSec}s，分数 ${m.score}${m.errors.length ? `，报错 ${m.errors.length}` : ''}\n`)
    }
    // 分关通过率：第 N 关被尝试了多少次、过了多少次
    const attempted = Array(LEVEL_COUNT).fill(0), cleared = Array(LEVEL_COUNT).fill(0)
    runs.forEach((m) => {
      for (let l = 0; l < LEVEL_COUNT; l++) {
        if (m.levelsCleared >= l || m.won) attempted[l]++
        if (m.levelsCleared > l || m.won) cleared[l]++
      }
    })
    rows.push({
      name: persona.name, note: persona.note, runs: runs.length,
      wins: runs.filter((m) => m.won).length,
      winRate: pct(runs.filter((m) => m.won).length, runs.length),
      levelRate: cleared.map((c, i) => pct(c, attempted[i])),
      levelTimes: runs.flatMap((m) => m.levelTimes),
      slackPct: Array.from({ length: LEVEL_COUNT }, (_, i) => {
        const got = runs.filter((m) => m.levelSlack[i] !== undefined)
        const total = avg(got.map((m) => m.levelTotals[i])) || 1
        return Math.round((avg(got.map((m) => m.levelSlack[i])) / total) * 100)
      }),
      looksPerPair: avg(runs.map((m) => (m.pairs ? m.looks / m.pairs : 0))),
      maxCombo: Math.max(...runs.map((m) => m.maxCombo)),
      iceTaps: avg(runs.map((m) => m.iceTaps)),
      mistakeTaps: avg(runs.map((m) => m.mistakeTaps)),
      autoShuffles: avg(runs.map((m) => m.autoShuffles)),
      hintsUsed: avg(runs.map((m) => m.hintsUsed)),
      shufflesUsed: avg(runs.map((m) => m.shufflesUsed)),
      score: avg(runs.map((m) => m.score)),
      errors: runs.reduce((n, m) => n + m.errors.length, 0),
    })
  }
} finally {
  await browser.close()
  close()
}

if (AS_JSON) {
  console.log(JSON.stringify({ rows, verdicts: verdict(rows) }, null, 2))
} else {
  for (const r of rows) {
    console.log(`\n══ ${r.name}（${r.note}） ══`)
    console.log(`  通关 ${r.wins}/${r.runs} 局（${r.winRate}%）    分关通过率 ${r.levelRate.map((v, i) => 'L' + (i + 1) + ' ' + v + '%').join(' → ')}`)
    console.log(`  过关余量 ${r.slackPct.map((v, i) => 'L' + (i + 1) + ' 剩 ' + v + '%').join(' / ')}    每找一对看 ${r.looksPerPair.toFixed(1)} 眼`)
    console.log(`  平均每关用时 ${avg(r.levelTimes).toFixed(1)} 秒    最高连击 ×${r.maxCombo}    平均分数 ${Math.round(r.score)}`)
    console.log(`  阻力：冰冻额外点击 ${r.iceTaps.toFixed(1)}/局、手误点击 ${r.mistakeTaps.toFixed(1)}/局、死锁自动洗牌 ${r.autoShuffles.toFixed(1)}/局`)
    console.log(`  消耗：提示 ${r.hintsUsed.toFixed(1)}/局、洗牌 ${r.shufflesUsed.toFixed(1)}/局    控制台报错 ${r.errors}`)
  }
  console.log('\n══ 红线 ══')
  const vs = verdict(rows)
  for (const v of vs) console.log(`  ${v.ok ? '✓' : '⚠'} ${v.text}`)
  const bad = vs.filter((v) => !v.ok).length
  console.log(`\n${bad ? `${bad} 条越线，该调参数或改玩法` : '全部在线内'}`)
  if (bad) process.exitCode = 1
}
