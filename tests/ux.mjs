import assert from 'node:assert/strict'
import { after, afterEach, before, test } from 'node:test'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { chromium } from 'playwright-core'
import { runInNewContext } from 'node:vm'

const ROOT = resolve(import.meta.dirname, '..')
const CHROME = process.env.CHROME_PATH || (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome')
let browser, server, url, gameHtml
const pageErrors = []

before(async () => {
  const html = process.env.UX_BASELINE === '1'
    ? execFileSync('git', ['show', '8f32cdb:src/index.html'], { cwd: ROOT })
    : await readFile(process.env.GAME_HTML || resolve(ROOT, 'src/index.html'))
  gameHtml = html.toString()
  server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(html)
  })
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
  url = `http://127.0.0.1:${server.address().port}/`
  browser = await chromium.launch({ executablePath: CHROME })
})

after(async () => {
  await browser?.close()
  if (server) await new Promise((ok) => server.close(ok))
})

afterEach(() => {
  assert.deepEqual(pageErrors.splice(0), [], 'browser has no JavaScript or console errors')
})

async function openGame(storage = {}, { cloud = false, clock = false, menu = false, ...options } = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, ...options })
  await context.route('**/*', (route) => new URL(route.request().url()).hostname === '127.0.0.1'
    ? route.continue() : route.abort())
  await context.addInitScript(({ entries, cloud }) => {
    if (!sessionStorage.getItem('qtgame-ux-seeded')) {
      for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value)
      sessionStorage.setItem('qtgame-ux-seeded', '1')
    }
    if (cloud) {
      // Local callback-only TAP substitute: no platform, account or filesystem access.
      const state = window.__uxCloud = { calls: [], resolve: null }
      let remote
      const mgr = {
        getArchiveList: ({ success }) => {
          state.calls.push('getArchiveList')
          state.resolve = (save = null) => {
            remote = save
            success({ saves: save ? [{ name: 'qtgame-onet-save', uuid: 'ux-only', fileId: 'ux-only' }] : [] })
          }
        },
        getArchiveData: ({ success }) => { state.calls.push('getArchiveData'); success({ filePath: '/ux-only/save.json' }) },
        createArchive: ({ success }) => { state.calls.push('createArchive'); success({ uuid: 'ux-only' }) },
        updateArchive: ({ success }) => { state.calls.push('updateArchive'); success({}) },
        deleteArchive: ({ success }) => { state.calls.push('deleteArchive'); success({}) }
      }
      const fs = {
        readFile: ({ success }) => { state.calls.push('readFile'); success({ data: JSON.stringify(remote) }) },
        writeFile: ({ success }) => { state.calls.push('writeFile'); success({}) }
      }
      window.tap = { env: { USER_DATA_PATH: '/ux-only' }, getCloudSaveManager: () => mgr, getFileSystemManager: () => fs }
    }
  }, { entries: storage, cloud })
  const page = await context.newPage()
  if (clock) {
    await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') })
    await page.clock.pauseAt(new Date('2026-01-01T00:01:00Z'))
  }
  page.setDefaultTimeout(4000)
  page.on('pageerror', (error) => pageErrors.push(String(error)))
  page.on('console', (message) => { if (message.type() === 'error') pageErrors.push(message.text()) })
  await page.goto(url)
  // Existing gameplay/teaching scenarios explicitly enter a fresh run. Menu
  // scenarios and cloud reads opt out so startup waiting is tested directly.
  if (!menu && !cloud && !storage['qtgame-onet-save']) await page.click('#menuStart')
  return { page, context }
}

async function visible(page, selector) {
  return page.locator(selector).isVisible()
}

async function continueRun(page) {
  await page.click(await visible(page, '#menu') ? '#menuContinue' : '#again')
}

async function closeSettings(page, { escape = false } = {}) {
  await page.evaluate(() => {
    const dialog = document.getElementById('settingsDialog')
    // .open changes before close is delivered. This listener runs after the
    // product's listener, without assuming a running game or an enabled pause.
    dialog.dataset.uxCloseDelivered = 'false'
    dialog.addEventListener('close', () => { dialog.dataset.uxCloseDelivered = 'true' }, { once: true })
  })
  if (escape) await page.keyboard.press('Escape')
  else await page.click('#settingsClose')
  await page.waitForFunction(() => {
    const dialog = document.getElementById('settingsDialog')
    return !dialog.open && dialog.dataset.uxCloseDelivered === 'true'
  })
}

function savedRun(cells, overrides = {}) {
  const grid = Array.from({ length: 8 }, () => Array(10).fill(0))
  for (const [x, y, sym] of cells) grid[y][x] = sym
  const resources = { score: 0, combo: 1, lastMatch: 0, hints: 3, shuffles: 3,
    adUsed: { hint: 0, shuffle: 0, time: 0, revive: 0 } }
  return { v: 1, t: 1, failed: false, level: 0, grid, ice: {}, tilesLeft: cells.length / 2,
    timeLeft: 50, ...resources, snapshot: { ...resources }, ...overrides }
}

function saveStorage(run) {
  return { 'qtgame-onet-save': JSON.stringify(run), 'qtgame-onet-tutorial-v1': '1' }
}

async function persistedRun(page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem('qtgame-onet-save')))
}

function assertRunProgress(actual, expected, message) {
  assert.ok(actual, `${message}: saved run still exists`)
  for (const field of ['failed', 'grid', 'ice', 'tilesLeft', 'level', 'score', 'combo', 'timeLeft', 'hints', 'shuffles', 'adUsed', 'snapshot']) {
    assert.deepEqual(actual[field], expected[field], `${message}: ${field}`)
  }
}

function tile(page, x, y) {
  return page.locator(`#tiles .tile[style="left: ${x * 10}%; top: ${y * 12.5}%; width: 10%; height: 12.5%;"]`)
}

async function attemptLoadingHelp(page, entry) {
  assert.equal(await page.locator('#overTitle').textContent(), '读取云存档')
  assert.deepEqual(await page.evaluate(() => window.__uxCloud.calls), ['getArchiveList'])
  assert.equal(await visible(page, entry), false, 'loading actions are hidden, not dimmed')
  // Also bypass native disabled dispatch to verify the handler's loading guard.
  await page.locator(entry).dispatchEvent('click')
  return page.evaluate(() => ({
    disabled: ['rule', 'settingsOpen'].map((id) => document.getElementById(id).disabled),
    hidden: ['rule', 'settingsOpen'].map((id) => document.getElementById(id).hidden),
    tutorial: document.getElementById('tutorial').classList.contains('on'),
    settings: document.getElementById('settingsDialog').open
  }))
}

async function settleTestCloud(page, mode, save = null) {
  if (mode === 'resolved') await page.evaluate((value) => window.__uxCloud.resolve(value), save)
  else {
    await page.clock.runFor(2999)
    assert.equal(await page.locator('#overTitle').textContent(), '读取云存档', 'fallback must not settle early')
    await page.clock.runFor(1)
  }
}

for (const learned of [false, true]) for (const mode of ['resolved', 'fallback']) {
  test(`cloud initialization ${learned ? 'learned' : 'first visit'} ${mode}: help waits and new game remains playable`, async () => {
    const storage = learned ? { 'qtgame-onet-tutorial-v1': '1' } : {}
    const { page, context } = await openGame(storage, { cloud: true, clock: true })
    try {
      const pending = await attemptLoadingHelp(page, learned ? '#settingsOpen' : '#rule')
      await settleTestCloud(page, mode)
      assert.equal(await visible(page, '#menu'), true, 'cloud settlement waits at the menu')
      assert.equal(await visible(page, '#tutorial'), false, 'teaching follows an explicit Start')
      if (!learned) {
        await page.click('#menuStart')
        assert.equal(await visible(page, '#tutorial'), true, 'settle must still open the automatic first tutorial')
        const skipLabel = await page.locator('#tutorialSkip').textContent()
        if (mode === 'fallback') await page.evaluate((value) => window.__uxCloud.resolve(value), savedRun([[2,3,'🍋'],[6,3,'🍋']]))
        await page.clock.runFor(4000)
        assert.equal(await page.evaluate(() => localStorage.getItem('qtgame-onet-save')), null, 'first tutorial must not create a timed save')
        await page.click('#tutorialSkip')
        assert.equal(await page.locator('#tiles .tile').count(), 48, 'after closing the first tutorial, start a real 48-tile game')
        assert.equal(skipLabel, '跳过', 'loading clicks must not replace the first tutorial with a replay')
      } else {
        await page.locator('#settingsOpen').dispatchEvent('click')
        const paused = await page.locator('#time').textContent()
        if (mode === 'fallback') await page.evaluate((value) => window.__uxCloud.resolve(value), savedRun([[2,3,'🍋'],[6,3,'🍋']]))
        await page.clock.runFor(4000)
        assert.equal(await page.locator('#time').textContent(), paused, 'settled settings must pause the clock, including late callbacks')
        await closeSettings(page)
        assert.equal(await page.locator('#tiles .tile').count(), 48)
        assert.equal(await visible(page, '#menu'), true, 'menu help cannot start the clock')
        await page.click('#menuStart')
      }
      assert.deepEqual(pending, { disabled: [true, true], hidden: [true, true], tutorial: false, settings: false },
        'both help entries are hidden and even dispatched loading clicks are ignored')
      assert.equal(await page.locator('#rule').isDisabled(), false)
      assert.equal(await page.locator('#settingsOpen').isDisabled(), false)
      const started = await page.evaluate(() => JSON.parse(localStorage.getItem('qtgame-onet-save')))
      assert.equal(started.tilesLeft, 24)
      for (const entry of ['#rule', '#settingsOpen']) {
        await page.click(entry)
        const time = await page.locator('#time').textContent()
        await page.clock.runFor(1200)
        assert.equal(await page.locator('#time').textContent(), time, `${entry} pauses after cloud initialization`)
        const pausedSave = await page.evaluate(() => JSON.parse(localStorage.getItem('qtgame-onet-save')))
        assert.deepEqual(pausedSave.grid, started.grid, 'help must not redeal the new game')
        if (entry === '#rule') await page.click('#tutorialSkip')
        else await closeSettings(page)
        await page.clock.runFor(1200)
        assert.notEqual(await page.locator('#time').textContent(), time, 'closing help resumes the existing clock')
      }
    } finally { await context.close() }
  })

  test(`cloud initialization ${learned ? 'learned' : 'first visit'} ${mode}: saved card survives help without starting`, async () => {
    const local = savedRun([[2,3,'🍋'],[6,3,'🍋'],[2,5,'🍎'],[6,5,'🍎']], { score: 700, hints: 2, shuffles: 1, timeLeft: 40 })
    const remote = { ...local, t: 2, score: 900, timeLeft: 35 }
    const picked = mode === 'resolved' ? remote : local
    const storage = { 'qtgame-onet-save': JSON.stringify(local), ...(learned ? { 'qtgame-onet-tutorial-v1': '1' } : {}) }
    const { page, context } = await openGame(storage, { cloud: true, clock: true })
    try {
      const pending = await attemptLoadingHelp(page, learned ? '#settingsOpen' : '#rule')
      await settleTestCloud(page, mode, remote)
      assert.deepEqual(pending, { disabled: [true, true], hidden: [true, true], tutorial: false, settings: false })
      assert.equal(await visible(page, '#tutorial'), false, 'existing save takes precedence over the first tutorial')
      assert.equal(await visible(page, '#menu'), true)
      assert.deepEqual(await page.locator('#menu button:visible').allTextContents(), ['开始','继续'])
      assert.equal(await page.locator('#rule').isDisabled(), false)
      assert.equal(await page.locator('#settingsOpen').isDisabled(), false)
      const before = await page.evaluate(() => JSON.parse(localStorage.getItem('qtgame-onet-save')))
      for (const field of ['grid', 'ice', 'tilesLeft', 'level', 'score', 'hints', 'shuffles', 'timeLeft', 'adUsed', 'snapshot']) {
        assert.deepEqual(before[field], picked[field], `correct ${mode} save field ${field}`)
      }
      for (const entry of ['#rule', '#settingsOpen']) {
        await page.click(entry)
        if (mode === 'fallback' && entry === '#rule') await page.evaluate((value) => window.__uxCloud.resolve(value), remote)
        await page.clock.runFor(4000)
        assert.equal(await page.locator('#time').textContent(), picked.timeLeft + 's')
        if (entry === '#rule') await page.click('#tutorialSkip')
        else await closeSettings(page)
        await page.clock.runFor(1200)
        assert.equal(await page.locator('#time').textContent(), picked.timeLeft + 's', 'closing help on a save card must not start the clock')
        assert.equal(await visible(page, '#menu'), true)
        assert.equal(await visible(page, '#over'), false)
        assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('qtgame-onet-save'))), before,
          'help and late callbacks must not replace or write the selected save')
      }
      await continueRun(page)
      await tile(page, 2, 3).click()
      await tile(page, 6, 3).click()
      assert.equal(await page.locator('#score').textContent(), String(picked.score + 100), 'explicit continue resumes the selected saved board')
    } finally { await context.close() }
  })
}

test('main menu waits for start and hides controls that do not apply', async () => {
  const {page,context}=await openGame({'qtgame-onet-tutorial-v1':'1'},{clock:true,menu:true})
  try {
    assert.equal(await visible(page,'#menu'),true)
    assert.equal(await page.locator('#menuStart').textContent(),'开始')
    assert.equal(await visible(page,'#menuContinue'),false,'no continue action without a saved run')
    for(const id of ['hint','shuffle','endGame','pause','restart']) assert.equal(await visible(page,`#${id}`),false,`${id} is absent from menu`)
    await page.clock.runFor(10000)
    assert.equal(await page.evaluate(()=>localStorage.getItem('qtgame-onet-save')),null)
    await page.click('#menuStart')
    assert.equal(await visible(page,'#menu'),false)
    assert.equal(await page.locator('#time').textContent(),'75s')
    for(const id of ['hint','shuffle','endGame','pause','restart'])assert.equal(await visible(page,`#${id}`),true)
    assert.deepEqual(await page.locator('.play-tools > button').evaluateAll(es=>es.map(e=>e.id)),['hint','shuffle'])
    assert.deepEqual(await page.locator('.tools > button').evaluateAll(es=>es.map(e=>e.id)),['endGame','pause','restart'])
  }finally{await context.close()}
})

test('end returns to menu and continue preserves the exact run across help and reload', async () => {
  const run=savedRun([[2,3,'🍋'],[6,3,'🍋'],[2,5,'🍎'],[6,5,'🍎']],
    {level:2,score:700,hints:2,shuffles:1,timeLeft:40.75,ice:{'2,3':1},
      adUsed:{hint:1,shuffle:0,time:1,revive:0}})
  const {page,context}=await openGame(saveStorage(run),{clock:true,menu:true})
  try {
    await page.click('#menuContinue')
    await tile(page,2,5).click()
    await page.click('#endGame')
    assert.equal(await visible(page,'#menu'),true)
    const save=await persistedRun(page)
    assertRunProgress(save,run,'end keeps the precise paused run')
    await page.clock.runFor(15000)
    await page.click('#rule');await page.click('#tutorialSkip')
    await page.click('#settingsOpen');await closeSettings(page)
    assert.equal(await visible(page,'#menu'),true)
    assert.deepEqual(await persistedRun(page),save)
    await page.click('#menuContinue')
    const liveContinued=await persistedRun(page)
    assert.equal(liveContinued.timeLeft,save.timeLeft,'same-session Continue immediately restores the exact fractional time without refilling')
    assertRunProgress(liveContinued,save,'same-session Continue retains the run')
    assert.equal(await page.locator('#time').textContent(),'41s')
    assert.equal(await tile(page,2,5).evaluate(el=>el.classList.contains('on')),true,'same-session menu preserves selection')
    await page.clock.runFor(1200)
    assert.equal(await page.locator('#time').textContent(),'40s','resumed clock spends only the advanced time')
    await page.click('#endGame')
    const elapsed=await persistedRun(page)
    assert.ok(Math.abs(elapsed.timeLeft-(save.timeLeft-1.2))<1e-9,'live Continue decrements the original fractional time by 1.2 seconds')
    assertRunProgress(elapsed,{...save,timeLeft:elapsed.timeLeft},'advancing the clock changes no other progress')
    await page.click('#menuContinue')
    assert.equal((await persistedRun(page)).timeLeft,elapsed.timeLeft,'another immediate Continue cannot refill the clock')
    assert.equal(await tile(page,2,5).evaluate(el=>el.classList.contains('on')),true,'selection survives the timed menu roundtrip')
    await tile(page,6,5).click()
    assert.equal(await page.locator('#score').textContent(),'800')
    await page.click('#endGame')
    const beforeReload=await persistedRun(page)
    await page.reload()
    assert.equal(await visible(page,'#menu'),true)
    assert.deepEqual(await persistedRun(page),beforeReload,'reload reads the played board rather than reseeding it')
    await page.clock.runFor(10000)
    assert.equal(await page.locator('#score').textContent(),'800')
    await page.click('#menuContinue')
    assert.equal(await visible(page,'#menu'),false)
    assert.equal(await page.locator('#score').textContent(),'800')
    const restored=await persistedRun(page)
    assert.equal(restored.timeLeft,beforeReload.timeLeft,'reload Continue immediately restores the exact remaining time')
    assertRunProgress(restored,beforeReload,'reload Continue retains all persisted progress')
    await page.clock.runFor(1200)
    assert.notEqual(await page.locator('#time').textContent(),'50s')
    assert.equal(await page.locator('#time').textContent(),`${Math.ceil(restored.timeLeft-1.2)}s`)
    await page.click('#endGame')
    const afterReloadTick=await persistedRun(page)
    assert.ok(Math.abs(afterReloadTick.timeLeft-(restored.timeLeft-1.2))<1e-9,'restored clock decrements by the advanced 1.2 seconds')
    assertRunProgress(afterReloadTick,{...restored,timeLeft:afterReloadTick.timeLeft},'restored ticking changes no other progress')
  }finally{await context.close()}
})

test('restart waits behind a translucent start overlay and does not discard progress until confirmed', async () => {
  const run = savedRun([[2,3,'🍋'],[6,3,'🍋'],[2,5,'🍎'],[6,5,'🍎']],
    { level: 2, score: 700, hints: 2, shuffles: 1, ice: { '2,3': 1 },
      adUsed: { hint: 1, shuffle: 0, time: 1, revive: 0 },
      snapshot: { score: 600, combo: 1, lastMatch: 0, hints: 3, shuffles: 2,
        adUsed: { hint: 0, shuffle: 0, time: 0, revive: 0 } } })
  const {page,context}=await openGame(saveStorage(run),{clock:true,menu:true})
  try {
    await page.click('#menuContinue')
    const before = await persistedRun(page)
    await page.click('#restart')
    const waiting = await persistedRun(page)
    assertRunProgress(waiting, before, 'restart immediately retains persistence before Start')
    assert.equal(await visible(page,'#menu'),true)
    assert.equal(await page.locator('#menuStart').textContent(),'开始游戏')
    const color=await page.locator('#menu').evaluate(el=>getComputedStyle(el).backgroundColor)
    const rgba=color.match(/[\d.]+/g).map(Number)
    assert.equal(rgba.length,4);assert.ok(rgba[3]>0 && rgba[3]<1,'start mask is translucent')
    await page.clock.runFor(20000)
    assert.deepEqual(await persistedRun(page), waiting, 'waiting for restart confirmation cannot change the saved run')
    assert.equal(await page.locator('#score').textContent(),'700')
    assert.equal(await page.locator('#time').textContent(),'50s')
    await page.click('#menuContinue')
    assert.equal(await page.locator('#score').textContent(),'700','continue cancels restart')
    assertRunProgress(await persistedRun(page), waiting, 'same-session Continue cancels restart without changing progress')
    await page.click('#restart')
    const beforeReload = await persistedRun(page)
    assertRunProgress(beforeReload, waiting, 'a second restart still retains persistence')
    await page.reload()
    assert.equal(await visible(page, '#menu'), true)
    assert.equal(await visible(page, '#menuContinue'), true, 'reload still offers the saved run before any Start')
    assert.deepEqual(await persistedRun(page), beforeReload, 'reload reads real persistence, not the initial fixture')
    await page.clock.runFor(5000)
    assert.deepEqual(await persistedRun(page), beforeReload, 'restored confirmation wait cannot spend progress')
    await page.click('#menuContinue')
    assertRunProgress(await persistedRun(page), beforeReload, 'Continue after reload restores every saved field')
    assert.equal(await page.locator('#score').textContent(), '700')
    assert.equal(await page.locator('#tiles .frozen').count(), 1)
    await page.click('#restart');await page.click('#menuStart')
    assert.equal(await visible(page,'#menu'),false)
    assert.equal(await page.locator('#score').textContent(),'0')
    assert.equal(await page.locator('#tiles .tile').count(),48)
    assert.equal(await page.locator('#time').textContent(),'75s')
    assert.equal(await page.locator('#best').textContent(),'700')
  }finally{await context.close()}
})

test('teaching uses concise instructions and no repeated next-click prose', async () => {
  const {page,context}=await openGame({'qtgame-onet-tutorial-v1':'1'},{clock:true,menu:true})
  try {
    await page.click('#rule')
    assert.equal(await page.locator('#tutorialTitle').textContent(),'教学 1/5')
    assert.equal(await page.locator('#tutorialText').textContent(),'依次点击两个柠檬。')
    assert.equal(await page.locator('#tutorialFeedback').textContent(),'')
    assert.equal(await visible(page,'#tutorialFeedback'),false)
    await page.click('#tutorialTiles button[aria-label="🍋"] >> nth=0')
    assert.equal(await page.locator('#tutorialFeedback').textContent(),'')
    assert.equal(await page.locator('#tutorialTiles .guide-next').count(),1)
    await page.click('#tutorialSkip')
    assert.equal(await visible(page,'#menu'),true)
  }finally{await context.close()}
})

for (const entry of ['first visit', 'menu', 'playing', 'paused']) {
  test(`teaching buttons stay Skip and Done from ${entry}`, async () => {
    const first = entry === 'first visit'
    const run = savedRun([[2,3,'🍋'],[6,3,'🍋'],[2,5,'🍎'],[6,5,'🍎']],
      { score: 700, hints: 2, shuffles: 1, timeLeft: 40.75 })
    const { page, context } = await openGame(first ? {} : saveStorage(run), { clock: true, menu: true })
    try {
      if (first) await page.click('#menuStart')
      else {
        if (entry !== 'menu') await page.click('#menuContinue')
        if (entry === 'paused') await page.click('#pause')
        await page.click('#rule')
      }
      const saved = await persistedRun(page)
      for (const sym of ['🍋','🍉','🍓','🍇','🍎']) {
        assert.equal(await page.locator('#tutorialSkip').textContent(), '跳过', 'top-right action always says Skip')
        assert.equal(await visible(page, '#tutorialDone'), false)
        const pair = page.locator(`#tutorialTiles button[aria-label="${sym}"]`)
        if (sym === '🍎') await pair.first().click()
        await pair.first().click()
        await pair.last().click()
        await page.clock.runFor(800)
      }
      assert.equal(await page.locator('#tutorialTitle').textContent(), '教学完成')
      assert.equal(await page.locator('#tutorialSkip').textContent(), '跳过')
      assert.equal(await visible(page, '#tutorialDone'), true)
      assert.equal(await page.locator('#tutorialDone').textContent(), '完成', 'bottom-right completed action always says Done')
      await page.click('#tutorialDone')
      assert.equal(await visible(page, '#tutorial'), false)
      assert.equal(await visible(page, '#menu'), entry === 'menu')
      assert.equal(await visible(page, '#pauseMask'), entry === 'paused')
      if (first) {
        assert.equal(await page.locator('#tiles .tile').count(), 48)
        assert.equal(await page.locator('#time').textContent(), '75s')
      } else assertRunProgress(await persistedRun(page), saved, 'renamed Done keeps its original exit behavior')
      await page.click('#rule')
      assert.equal(await page.locator('#tutorialSkip').textContent(), '跳过')
      await page.click('#tutorialSkip')
      assert.equal(await visible(page, '#tutorial'), false)
      assert.equal(await visible(page, '#menu'), entry === 'menu')
      assert.equal(await visible(page, '#pauseMask'), entry === 'paused')
    } finally { await context.close() }
  })
}

test('production and automation path finders agree with an independent direction-state search', async () => {
  const source = gameHtml.slice(gameHtml.indexOf('  function findPath('), gameHtml.indexOf('  function anyPair('))
  const findPath = runInNewContext(`${source}; findPath`, { W: 10, H: 8 })
  const intro = await readFile(resolve(ROOT, 'scripts/intro.mjs'), 'utf8')
  const introPath = runInNewContext(`${intro.slice(intro.indexOf('function findPath('), intro.indexOf('function pickPair('))}; findPath`, { W: 10, H: 8 })
  const playtest = await readFile(resolve(ROOT, 'tests/playtest.mjs'), 'utf8')
  const pickPair = runInNewContext(`${playtest.slice(playtest.indexOf('function findPair('), playtest.indexOf('// ---------- 一局'))}; findPair`, { W: 10, H: 8 })
  const oracle = (a, b, cells) => {
    const moves = [[1,0],[-1,0],[0,1],[0,-1]]
    const queue = [{ ...a, direction: -1, turns: 0 }], seen = new Map()
    for (let i = 0; i < queue.length; i++) {
      const p = queue[i]
      for (const [direction, [dx, dy]] of moves.entries()) {
        const x = p.x + dx, y = p.y + dy
        const turns = p.turns + (p.direction < 0 || p.direction === direction ? 0 : 1)
        if (x < 0 || y < 0 || x >= 10 || y >= 8 || turns > 2) continue
        if (x === b.x && y === b.y) return true
        if (cells[y][x]) continue
        const key = `${x},${y},${direction}`
        if ((seen.get(key) ?? 3) <= turns) continue
        seen.set(key, turns); queue.push({ x, y, direction, turns })
      }
    }
    return false
  }
  let seed = 17
  const random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296)
  for (let i = 0; i < 500; i++) {
    const cells = Array.from({ length: 8 }, (_, y) => Array.from({ length: 10 }, (_, x) =>
      x > 0 && x < 9 && y > 0 && y < 7 && random() < 0.55 ? '🍊' : 0))
    const a = { x: 1 + Math.floor(random() * 8), y: 1 + Math.floor(random() * 6) }
    const b = { x: 1 + Math.floor(random() * 8), y: 1 + Math.floor(random() * 6) }
    if (a.x === b.x && a.y === b.y) continue
    cells[a.y][a.x] = cells[b.y][b.x] = '🍋'
    const path = findPath(a, b, cells)
    const expected = oracle(a, b, cells)
    assert.equal(!!path, expected, `production path existence sample ${i}`)
    const tiles = [], board = {}
    for (let y = 1; y <= 6; y++) for (let x = 1; x <= 8; x++) if (cells[y][x]) {
      board[`${x},${y}`] = cells[y][x]; tiles.push({ x, y, sym: cells[y][x] })
    }
    assert.equal(introPath(board, a, b), expected, `material path existence sample ${i}`)
    assert.equal(!!pickPair([{ ...a, sym: '🍋' }, { ...b, sym: '🍋' }], tiles), expected,
      `playtest path existence sample ${i}`)
    if (!path) continue
    assert.ok(path.length <= 4, 'at most two bends')
    for (let j = 1; j < path.length; j++) {
      const p = path[j - 1], q = path[j], dx = Math.sign(q.x - p.x), dy = Math.sign(q.y - p.y)
      assert.ok(p.x === q.x || p.y === q.y)
      const n = Math.abs(q.x - p.x) + Math.abs(q.y - p.y)
      for (let k = 0; k <= n; k++) {
        const x = p.x + dx * k, y = p.y + dy * k
        if ((x === a.x && y === a.y) || (x === b.x && y === b.y)) continue
        assert.equal(cells[y][x], 0, `path must avoid occupied cells in sample ${i}`)
      }
    }
  }
})

test('mobile layouts fit the viewport and the tutorial can be reopened without dismissing a save card', async () => {
  for (const width of [320, 360, 420]) {
    const { page, context } = await openGame(saveStorage(savedRun([[2,3,'🍋'],[6,3,'🍋']])) ,
      { viewport: { width, height: 640 } })
    try {
      await page.click('#rule')
      assert.equal(await visible(page, '#tutorial'), true)
      const bounds = await page.locator('.tutorial-card').boundingBox()
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width)
      assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 640)
      await page.keyboard.press('Escape')
      assert.equal(await visible(page, '#menu'), true, 'rules return to menu, not a running clock')
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    } finally {
      await context.close()
    }
  }
})

test('short-screen tutorial keeps the exit reachable and every lesson names the current action', async () => {
  const { page, context } = await openGame({}, { viewport: { width: 1000, height: 420 } })
  try {
    const exit = await page.locator('#tutorialSkip').boundingBox()
    assert.ok(exit.y >= 0, 'tutorial exit must not be clipped above the scroll area')
    await page.click('#tutorialTiles button >> nth=0')
    assert.equal(await page.locator('#tutorialFeedback').textContent(), '')
    assert.equal(await page.locator('#tutorialText').textContent(), '依次点击两个柠檬。')
    assert.equal(await page.locator('#tutorialTiles .guide-next').count(),1)
    await page.click('#tutorialSkip')
    assert.equal(await visible(page, '#tutorial'), false)
  } finally {
    await context.close()
  }
})

test('ads appear only when useful; hints and shuffle still work', async () => {
  const { page, context } = await openGame({ 'qtgame-onet-tutorial-v1': '1' })
  try {
    assert.equal(await visible(page, '#adline'), false)
    for (let i = 0; i < 3; i++) await page.click('#hint')
    assert.equal(await page.locator('#hintLeft').textContent(), '0')
    assert.equal(await visible(page, '#adHint'), true)
    assert.equal(await visible(page, '#adShuffle'), false)
    await page.click('#shuffle')
    assert.equal(await page.locator('#shuffleLeft').textContent(), '2')
    await page.click('#adHint')
    assert.equal(await visible(page, '.ad-mask'), true)
    await page.waitForSelector('.ad-mask', { state: 'detached', timeout: 5000 })
    assert.equal(await page.locator('#hintLeft').textContent(), '1')
    assert.equal(await visible(page, '#adHint'), false)
  } finally {
    await context.close()
  }
})

test('blocked matches shake and draw a red orthogonal attempt through highlighted blockers, then clear feedback', async () => {
  const cells = [[2,3,'🍓'], [6,3,'🍓'], [1,3,'🍊'], [3,3,'🍊'], [2,2,'🍋'], [2,4,'🍋']]
  const { page, context } = await openGame(saveStorage(savedRun(cells)))
  try {
    await continueRun(page)
    await tile(page, 2, 3).click()
    await tile(page, 6, 3).click()
    assert.equal(await page.locator('#paths .link.blocked').count(), 1, 'blocked matching fruit draws a red attempt')
    assert.ok(await page.locator('#tiles .blocking').count() > 0, 'show the actual blockers')
    assert.equal(await page.locator('.app').evaluate((el) => el.classList.contains('shake')), true)
    assert.equal(await page.locator('#tiles .tile.on').count(), 0, 'a blocked connection clears both selections')
    assert.equal(await page.locator('#score').textContent(), '0')
    assert.equal(await page.locator('#tiles .tile:not(.gone)').count(), cells.length)
    const points = await page.locator('#paths .blocked').getAttribute('points')
    const path = points.split(' ').map((p) => p.split(',').map(Number))
    assert.ok(path.length <= 4)
    for (let i = 1; i < path.length; i++) {
      assert.ok(path[i][0] === path[i - 1][0] || path[i][1] === path[i - 1][1], 'never draw diagonal failure lines')
    }
    assert.ok(await page.locator('#paths').evaluate((el) => +getComputedStyle(el).zIndex) >
      await page.locator('#tiles').evaluate((el) => +getComputedStyle(el).zIndex), 'line must be visible on top of fruit')
    await page.waitForTimeout(1200)
    assert.equal(await page.locator('#paths .blocked').count(), 0)
    assert.equal(await page.locator('#tiles .blocking').count(), 0)
    await tile(page, 2, 3).click()
    assert.equal(await page.locator('#paths .blocked').count(), 0, 'one fresh click only selects a fruit')
    await tile(page, 6, 3).click()
    assert.equal(await page.locator('#paths .blocked').count(), 1)
    await page.click('#shuffle')
    assert.equal(await page.locator('#paths .blocked').count(), 0, 'a new layout invalidates the old failed path')
    assert.equal(await page.locator('#tiles .blocking').count(), 0)
  } finally {
    await context.close()
  }
})

test('blocked connection requires two fresh clicks before a later valid pair can disappear', async () => {
  const cells = [[2,3,'🍓'],[6,3,'🍓'],[6,5,'🍓'],[8,5,'🍓'],
    [1,3,'🍊'],[3,3,'🍊'],[2,2,'🍋'],[2,4,'🍋']]
  const {page,context}=await openGame(saveStorage(savedRun(cells)),{clock:true})
  try {
    await continueRun(page)
    await tile(page,2,3).click()
    await tile(page,6,3).click()
    assert.equal(await page.locator('#paths .blocked').count(),1)
    assert.equal(await page.locator('#tiles .tile.on').count(),0)
    assert.equal(await page.locator('#score').textContent(),'0')
    await tile(page,6,5).click()
    assert.equal(await tile(page,6,5).evaluate(el=>el.classList.contains('on')),true)
    assert.equal(await tile(page,6,3).evaluate(el=>el.classList.contains('gone')),false,
      'the second fruit from the rejected attempt must not remain armed')
    assert.equal(await page.locator('#score').textContent(),'0','one fresh click must not complete a pair')
    await tile(page,8,5).click()
    assert.equal(await page.locator('#score').textContent(),'100')
    assert.equal(await page.locator('#tiles .tile.on').count(),0)
    assert.equal(await tile(page,6,3).evaluate(el=>el.classList.contains('gone')),false)
  } finally {await context.close()}
})

test('blocked feedback shakes once; later selection, deselection and valid matches do not', async () => {
  const cells = [[2,3,'🍓'],[6,3,'🍓'],[1,3,'🍊'],[3,3,'🍊'],[2,2,'🍋'],[2,4,'🍋']]
  const { page, context } = await openGame(saveStorage(savedRun(cells)), { clock: true })
  try {
    await continueRun(page)
    await tile(page, 2, 3).click()
    await tile(page, 6, 3).click()
    assert.equal(await page.locator('.app').evaluate((el) => el.classList.contains('shake')), true)
    await page.clock.runFor(300)
    assert.equal(await page.locator('.app').evaluate((el) => el.classList.contains('shake')), false,
      'the 240ms shake must clean itself up without another click')
    assert.equal(await page.locator('#paths .blocked').count(), 1, 'the red explanation outlives the short shake')
    await tile(page, 1, 3).click()
    assert.equal(await tile(page, 1, 3).evaluate((el) => el.classList.contains('on')), true)
    assert.equal(await page.locator('.app').evaluate((el) => el.classList.contains('shake')), false,
      'switching fruit after a failure must not shake the screen again')
    await tile(page, 1, 3).click()
    await tile(page, 2, 2).click()
    assert.equal(await page.locator('.app').evaluate((el) => el.classList.contains('shake')), false)
    await tile(page, 2, 4).click()
    assert.equal(await page.locator('#score').textContent(), '100')
    assert.equal(await page.locator('.app').evaluate((el) => el.classList.contains('shake')), false)
    assert.equal(await page.locator('#paths .blocked').count(), 0)
  } finally { await context.close() }
})

test('different fruit gives distinct error feedback without pretending an obstacle blocked it', async () => {
  const { page, context } = await openGame(saveStorage(savedRun([[2,3,'🍋'],[3,3,'🍎'],[6,3,'🍋'],[7,3,'🍎']])),
    { reducedMotion: 'reduce' })
  try {
    await continueRun(page)
    await tile(page, 2, 3).click()
    await tile(page, 3, 3).click()
    assert.equal(await page.locator('#tiles .float.error').textContent(), '图案不同')
    assert.equal(await page.locator('#paths .blocked').count(), 0)
    assert.equal(await page.locator('.app').evaluate((el) => getComputedStyle(el).animationName), 'none')
    assert.equal(await tile(page, 3, 3).evaluate((el) => el.classList.contains('on')), true)
  } finally {
    await context.close()
  }
})

for (const blocked of [false, true]) {
  test(`reduced motion keeps ${blocked ? 'blocked' : 'mismatch'} error feedback static without hiding it`, async () => {
    const cells = blocked
      ? [[2,3,'🍓'],[6,3,'🍓'],[1,3,'🍊'],[3,3,'🍊'],[2,2,'🍋'],[2,4,'🍋']]
      : [[2,3,'🍋'],[3,3,'🍎'],[6,3,'🍋'],[7,3,'🍎']]
    const { page, context } = await openGame(saveStorage(savedRun(cells)), { reducedMotion: 'reduce', clock: true })
    try {
      await continueRun(page)
      await tile(page, 2, 3).click()
      await tile(page, blocked ? 6 : 3, 3).click()
      const feedback = page.locator('#tiles .float.error')
      const readStyle = () => feedback.evaluate((el) => {
        const css = getComputedStyle(el)
        return { reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
          animation: css.animationName, transform: css.transform, opacity: css.opacity,
          color: css.color, text: el.textContent }
      })
      const first = await readStyle()
      assert.equal(first.reduced, true, 'Chrome must actually match the reduce media query')
      assert.equal(first.text, blocked ? '被挡住了' : '图案不同')
      assert.equal(first.animation, 'none', 'new error feedback must not inherit the rise displacement animation')
      assert.equal(first.opacity, '1', 'the static error text remains visible')
      assert.equal(first.color, 'rgb(255, 120, 110)')
      assert.equal(await visible(page, '#tiles .float.error'), true)
      assert.equal(await page.locator('.app').evaluate((el) => getComputedStyle(el).animationName), 'none')
      await page.waitForTimeout(140)
      const later = await readStyle()
      assert.equal(later.transform, first.transform, 'computed error-text transform stays stationary over real browser frames')
      assert.equal(later.opacity, '1')
      assert.equal(await page.locator('#paths .blocked').count(), blocked ? 1 : 0)
      if (blocked) {
        assert.equal(await page.locator('#paths .blocked').evaluate((el) => getComputedStyle(el).stroke), 'rgb(239, 77, 72)')
        assert.ok(await page.locator('#tiles .blocking').count() > 0, 'static red path and blocker feedback are preserved')
      }
      await page.emulateMedia({ reducedMotion: 'no-preference' })
      const normal = await readStyle()
      assert.equal(normal.reduced, false)
      assert.equal(normal.animation, 'rise', 'normal-motion feedback is unchanged')
      await page.clock.runFor(700)
      assert.equal(await feedback.count(), 0, 'static fallback retains the existing feedback lifetime')
    } finally { await context.close() }
  })
}

test('timeout copy contains only the title and this runs score', async () => {
  const run = savedRun([[2,3,'🍋'],[6,3,'🍋']], { score: 1234, timeLeft: 1 })
  const { page, context } = await openGame(saveStorage(run), { clock: true })
  try {
    await continueRun(page)
    await page.clock.runFor(1200)
    assert.equal(await visible(page, '#over'), true)
    assert.equal(await page.locator('#overTitle').textContent(), '时间到！')
    assert.equal(await page.locator('#overText').textContent(), '本局 1234 分')
    assert.equal(await page.locator('#score').textContent(), '1234')
    assert.equal(await visible(page, '#again'), true)
    assert.equal(await visible(page, '#retry'), true)
    assert.equal(await page.locator('#retry').textContent(), '再试一次')
    assert.equal(await visible(page, '#revive'), true)
  } finally { await context.close() }
})

test('failed-save retry card shows only score and short actions for every level, preserving retry and new-game behavior', async () => {
  const times=[75,66,58,60,65]
  for(let level=0;level<5;level++){
    const snapshot={score:3700,combo:1,lastMatch:0,hints:2,shuffles:1,adUsed:{hint:0,shuffle:0,time:0,revive:0}}
    const failed=savedRun([],{failed:true,level,score:3700,hints:2,shuffles:1,timeLeft:0,snapshot})
    const {page,context}=await openGame(saveStorage(failed),{clock:true,viewport:{width:level%2?320:1280,height:820}})
    try {
      assert.equal(await page.locator('#overTitle').textContent(),'','retry card has no redundant level heading')
      assert.equal(await visible(page,'#overTitle'),false,'empty heading consumes no space')
      assert.equal(await page.locator('#overText').textContent(),'3700 分')
      assert.deepEqual(await page.locator('#over button:visible').allTextContents(),['再试一次','新开一局'])
      await page.click('#rule');await page.click('#tutorialSkip')
      assert.equal(await page.locator('#overTitle').textContent(),'')
      await page.clock.runFor(2000)
      assert.equal(await visible(page,'#over'),true,'retry waits for an explicit action')
      await continueRun(page)
      assert.equal(await visible(page,'#over'),false)
      assert.equal(await page.locator('#time').textContent(),`${times[level]}s`)
      assert.equal(await page.locator('#tiles .tile').count(),48)
      const restored=await page.evaluate(()=>JSON.parse(localStorage.getItem('qtgame-onet-save')))
      assert.equal(restored.level,level)
      assert.equal(restored.score,3700)
      assert.equal(restored.hints,2);assert.equal(restored.shuffles,1)
      if(level===4){
        await page.click('#pause') // stop the real run before installing a different fixture for reload
        await page.evaluate(s=>localStorage.setItem('qtgame-onet-save',JSON.stringify(s)),failed)
        await page.reload();await page.click('#retry')
        assert.equal(await visible(page,'#menu'),true,'new game also waits for Start')
        await page.click('#menuStart')
        const started=await page.evaluate(()=>JSON.parse(localStorage.getItem('qtgame-onet-save')))
        assert.equal(started.level,0);assert.equal(started.score,0)
        assert.equal(started.hints,3);assert.equal(started.shuffles,3)
      }
    } finally {await context.close()}
  }
})

test('timeout actions use light solid buttons above a full-width revive row on desktop and mobile', async () => {
  for (const width of [320, 1280]) {
    const { page, context } = await openGame(saveStorage(savedRun([[2,3,'🍋'],[6,3,'🍋']], { timeLeft: 1 })),
      { clock: true, viewport: { width, height: 820 } })
    try {
      await continueRun(page)
      await page.clock.runFor(1200)
      const again = await page.locator('#again').boundingBox()
      const retry = await page.locator('#retry').boundingBox()
      const revive = await page.locator('#revive').boundingBox()
      for (const id of ['again', 'retry']) {
        const color = await page.locator(`#${id}`).evaluate((el) => getComputedStyle(el).backgroundColor)
        const channels = color.match(/[\d.]+/g).map(Number)
        assert.ok(channels.length === 3 || channels[3] === 1, `${id} must have an opaque background at ${width}px`)
        assert.ok(channels.slice(0, 3).every((c) => c >= 180), `${id} must be a light, filled button at ${width}px`)
      }
      assert.ok(Math.abs(again.y - retry.y) < 1, 'restart and retry occupy the same top row')
      assert.ok(again.x + again.width <= retry.x, 'top actions do not overlap')
      assert.ok(revive.y >= Math.max(again.y + again.height, retry.y + retry.height) + 8,
        'revive is underneath both non-ad actions')
      assert.ok(revive.width >= again.width * 1.8, 'revive fills its own row')
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      await page.click('#revive')
      await page.clock.runFor(3000)
      assert.equal(await visible(page, '#over'), false, 'revive still restores this board')
      assert.equal(await page.locator('#tiles .tile:not(.gone)').count(), 2)
      await page.clock.runFor(31000)
      assert.equal(await visible(page, '#over'), true)
      assert.equal(await visible(page, '#revive'), false, 'each level keeps its original one-revive limit')
      assert.equal(await page.locator('#again').evaluate((el) => getComputedStyle(el).backgroundColor), 'rgb(238, 224, 200)')
      await page.click('#retry')
      assert.equal(await visible(page, '#over'), false, 'retry remains a working non-ad action')
      assert.equal(await page.locator('#time').textContent(), '75s')
    } finally { await context.close() }
  }
})

test('completed level can end to menu and continue into the next level without clearing progress', async () => {
  const { page, context } = await openGame(saveStorage(savedRun([[2,3,'🍋'], [6,3,'🍋']])))
  try {
    await continueRun(page)
    await tile(page, 2, 3).click()
    await tile(page, 6, 3).click()
    assert.equal(await page.locator('#overTitle').textContent(), '第 1 关完成')
    assert.equal(await visible(page, '#overText'), false)
    assert.equal(await page.locator('#again').textContent(), '下一关')
    assert.equal(await visible(page, '#endGame'), true)
    assert.equal(await visible(page, '#retry'), false)
    assert.equal(await page.locator('#endGame').evaluate((el) => el.parentElement.className), 'tools')
    assert.equal(await page.locator('#score').textContent(), '100')
    await page.click('#endGame')
    assert.equal(await visible(page,'#menu'),true)
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('qtgame-onet-save')).tilesLeft),0)
    assert.equal(await page.evaluate(() => localStorage.getItem('qtgame-onet-best')), '100')
    assert.equal(await visible(page, '#endGame'), false)
    await page.click('#menuContinue')
    assert.match(await page.locator('#left').textContent(),/第 2 关/)
    assert.equal(await page.locator('#score').textContent(),'100')
    await page.click('#endGame')
    await page.reload()
    assert.equal(await page.locator('#best').textContent(), '100', 'best survives a real document reload')
    assert.equal(await visible(page,'#menu'),true)
    assert.equal(await page.locator('#score').textContent(),'100','ended run is still available')
  } finally {
    await context.close()
  }
})

for (const [level, nextSeconds, nextIce] of [[0,66,3], [1,58,4], [2,60,5], [3,65,6]]) {
  for (const action of ['endGame', 'restart']) {
    test(`real clear reload ${action} retains completed level ${level + 1} until explicit continue`, async () => {
      const adUsed = { hint: 1, shuffle: 0, time: 1, revive: 0 }
      const snapshot = { score: 4700, combo: 1, lastMatch: 0, hints: 3, shuffles: 2,
        adUsed: { hint: 0, shuffle: 0, time: 0, revive: 0 } }
      const run = savedRun([[2,3,'🍋'], [6,3,'🍋']],
        { level, timeLeft: 31.5, score: 5000, hints: 2, shuffles: 1, adUsed, snapshot })
      const { page, context } = await openGame(saveStorage(run), { clock: true, menu: true })
      try {
        await page.click('#menuContinue')
        await tile(page, 2, 3).click()
        await tile(page, 6, 3).click()
        const cleared = await persistedRun(page)
        assert.equal(cleared.tilesLeft, 0, 'the real final pair creates the completed save')
        assert.equal(cleared.score, 5100)
        assert.equal(cleared.timeLeft, 31.5)
        assert.deepEqual(cleared.snapshot, snapshot)
        await page.reload()
        assert.equal(await visible(page, '#over'), true)
        assert.equal(await visible(page, '#menu'), false)
        assert.equal(await page.locator('#overTitle').textContent(), `第 ${level + 1} 关完成`)
        assert.equal(await page.locator('#again').textContent(), '下一关')
        assert.equal(await page.locator('#time').textContent(), '32s')
        assert.deepEqual(await persistedRun(page), cleared, 'reload does not replay the seed or rewrite completion')
        const timeBar = await page.locator('#timeBar').evaluate(el => el.style.width)
        await page.click(`#${action}`)
        assert.equal(await visible(page, '#menu'), true)
        assert.equal(await visible(page, '#over'), false)
        assert.equal(await page.locator('#time').textContent(), '32s', 'restored completion keeps its finite timer in the menu')
        assert.equal(await page.locator('#timeBar').evaluate(el => el.style.width), timeBar)
        const menuSave = await persistedRun(page)
        assertRunProgress(menuSave, cleared, `${action} immediately retains restored completion`)
        await page.clock.runFor(20000)
        assert.equal(await page.locator('#time').textContent(), '32s')
        assert.deepEqual(await persistedRun(page), menuSave, 'waiting for Start cannot rewrite the completed run')
        await page.reload()
        assert.equal(await page.locator('#overTitle').textContent(), `第 ${level + 1} 关完成`)
        assert.equal(await page.locator('#time').textContent(), '32s')
        assert.deepEqual(await persistedRun(page), menuSave, 'a second reload retains the actual completed save')
        await page.click(`#${action}`)
        assertRunProgress(await persistedRun(page), cleared, 'restored menu still waits without losing progress')
        await page.click('#menuContinue')
        const continued = await persistedRun(page)
        assert.equal(await visible(page, '#menu'), false)
        assert.equal(await visible(page, '#over'), false)
        assert.equal(continued.level, level + 1)
        assert.equal(continued.tilesLeft, 24)
        assert.equal(continued.timeLeft, nextSeconds)
        for (const field of ['score', 'hints', 'shuffles', 'adUsed']) {
          assert.deepEqual(continued[field], cleared[field], `next level retains ${field}`)
        }
        assert.equal(await page.locator('#tiles .tile').count(), 48)
        assert.equal(await page.locator('#tiles .frozen').count(), nextIce)
        assert.equal(await page.locator('#time').textContent(), `${nextSeconds}s`)
      } finally { await context.close() }
    })
  }
}

test('cleared save promises the next level and continuing carries score and resources', async () => {
  const { page, context } = await openGame(saveStorage(savedRun([], { score: 6000, hints: 2, shuffles: 1 })))
  try {
    assert.equal(await page.locator('#overTitle').textContent(), '第 1 关完成')
    assert.equal(await page.locator('#again').textContent(), '下一关')
    assert.equal(await visible(page, '#overText'), false)
    await continueRun(page)
    assert.match(await page.locator('#left').textContent(), /第 2 关/)
    assert.equal(await page.locator('#time').textContent(), '66s')
    assert.equal(await page.locator('#score').textContent(), '6000')
    assert.equal(await page.locator('#hintLeft').textContent(), '2')
    assert.equal(await page.locator('#shuffleLeft').textContent(), '1')
    assert.equal(await page.locator('#tiles .frozen').count(), 3)
  } finally {
    await context.close()
  }
})

test('manual pause hides the board and freezes the exact run until explicit continue', async () => {
  const run = savedRun([[2,3,'🍋'],[6,3,'🍋'],[2,5,'🍎'],[6,5,'🍎']],
    { score: 700, hints: 2, shuffles: 1, ice: { '2,3': 1 } })
  const { page, context } = await openGame(saveStorage(run), { clock: true })
  try {
    assert.equal(await page.locator('#pause').count(), 1, 'a visible pause control must exist')
    assert.equal(await page.locator('#pause').isDisabled(), true, 'a save card is not an active run')
    assert.equal(await visible(page,'#pause'),false,'inactive controls are hidden')
    await continueRun(page)
    await tile(page, 2, 5).click()
    await page.click('#pause')
    assert.equal(await visible(page, '#pauseMask'), true)
    assert.equal(await page.locator('#pause').textContent(), '继续')
    assert.equal(await page.locator('#pause').getAttribute('aria-expanded'), 'true')
    assert.equal(await visible(page, '#tiles .tile >> nth=0'), false, 'paused fruit must not remain visible')
    assert.equal(await page.locator('#tiles').evaluate((el) => el.inert), true)
    assert.equal(await page.locator('#hint').isDisabled(), true)
    assert.equal(await page.locator('#shuffle').isDisabled(), true)
    assert.equal(await visible(page,'#hint'),false)
    assert.equal(await visible(page,'#shuffle'),false)
    assert.notEqual(await page.locator('#pauseMask').evaluate((el) => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)')
    const paused = await page.evaluate(() => JSON.parse(localStorage.getItem('qtgame-onet-save')))
    const time = await page.locator('#time').textContent()
    await page.locator('#hint').dispatchEvent('click')
    await page.locator('#shuffle').dispatchEvent('click')
    await page.clock.runFor(20000)
    assert.equal(await page.locator('#time').textContent(), time)
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('qtgame-onet-save'))), paused,
      'nothing in a paused run is spent, removed or rewritten')
    await page.click('#resume')
    assert.equal(await visible(page, '#pauseMask'), false)
    assert.equal(await page.locator('#pause').textContent(), '暂停')
    assert.equal(await page.locator('#pause').getAttribute('aria-expanded'), 'false')
    assert.equal(await page.locator('#tiles').evaluate((el) => el.inert), false)
    assert.equal(await tile(page, 2, 5).evaluate((el) => el.classList.contains('on')), true, 'selection survives pause')
    const resumed = await page.evaluate(() => JSON.parse(localStorage.getItem('qtgame-onet-save')))
    for (const key of ['grid','ice','score','hints','shuffles','timeLeft','adUsed','snapshot']) {
      assert.deepEqual(resumed[key], paused[key], `continue preserves ${key}`)
    }
    await tile(page, 6, 5).click()
    assert.equal(await page.locator('#score').textContent(), '800')
    await page.clock.runFor(1200)
    assert.notEqual(await page.locator('#time').textContent(), time, 'continue restarts the timer with no paused-time penalty')
  } finally { await context.close() }
})

test('manual pause stays paused across rules, settings and reload; restart clears the mask', async () => {
  const { page, context } = await openGame(saveStorage(savedRun([[2,3,'🍋'],[6,3,'🍋']], { score: 700 })), { clock: true })
  try {
    await continueRun(page)
    await page.click('#pause')
    const paused = await page.evaluate(() => JSON.parse(localStorage.getItem('qtgame-onet-save')))
    for (const entry of ['#rule', '#settingsOpen']) {
      await page.click(entry)
      await page.locator('#pause').dispatchEvent('click')
      await page.clock.runFor(4000)
      if (entry === '#rule') await page.click('#tutorialSkip')
      else await closeSettings(page)
      assert.equal(await visible(page, '#pauseMask'), true, `${entry} returns to manual pause`)
      await page.waitForFunction(() => !document.getElementById('pause').disabled)
      assert.equal(await page.locator('#pause').isDisabled(), false, `${entry} restores the pause control after its close event`)
      assert.equal(await page.locator('#time').textContent(), '50s')
    }
    await page.reload()
    await page.clock.runFor(4000)
    assert.equal(await visible(page,'#menu'),true,'a refreshed paused run waits for explicit continue')
    assert.equal(await page.locator('#time').textContent(), '50s')
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('qtgame-onet-save')))
    for (const key of ['grid','ice','score','hints','shuffles','timeLeft','adUsed','snapshot']) assert.deepEqual(saved[key], paused[key])
    await continueRun(page)
    await page.click('#pause')
    await page.click('#pause')
    assert.equal(await visible(page, '#pauseMask'), false, 'toolbar Continue also resumes')
    await page.click('#pause')
    await page.click('#restart')
    assert.equal(await visible(page, '#pauseMask'), false)
    assert.equal(await page.locator('#board').evaluate((el) => el.classList.contains('paused')), false)
    assert.equal(await visible(page,'#menu'),true)
    assert.equal(await page.locator('#tiles').evaluate((el) => el.inert), true)
    await page.clock.runFor(5000)
    assert.equal(await page.locator('#score').textContent(),'700')
    await page.click('#menuStart')
    assert.equal(await page.locator('#tiles').evaluate((el) => el.inert), false)
    assert.equal(await page.locator('#tiles .tile').count(), 48)
    assert.equal(await page.locator('#score').textContent(), '0')
    assert.equal(await page.locator('#best').textContent(), '700')
    await page.clock.runFor(1200)
    assert.equal(await page.locator('#time').textContent(), '74s')
  } finally { await context.close() }
})

test('manual pause is unavailable during onboarding, cloud reads, ads and result cards', async () => {
  const first = await openGame({}, { clock: true, cloud: true })
  try {
    await first.page.locator('#pause').dispatchEvent('click')
    assert.equal(await visible(first.page, '#pauseMask'), false)
    await settleTestCloud(first.page, 'resolved')
    await first.page.click('#menuStart')
    await first.page.locator('#pause').dispatchEvent('click')
    assert.equal(await visible(first.page, '#pauseMask'), false)
    assert.equal(await first.page.locator('#pause').isDisabled(), true)
    await first.page.click('#tutorialSkip')
    for (let i = 0; i < 3; i++) await first.page.click('#hint')
    await first.page.click('#adHint')
    assert.equal(await first.page.locator('#pause').isDisabled(), true)
    await first.page.locator('#pause').dispatchEvent('click')
    assert.equal(await visible(first.page, '#pauseMask'), false)
    await first.page.clock.runFor(3000)
    assert.equal(await first.page.locator('#pause').isDisabled(), false)
  } finally { await first.context.close() }
  const result = await openGame(saveStorage(savedRun([[2,3,'🍋'],[6,3,'🍋']], { timeLeft: 1 })), { clock: true })
  try {
    await continueRun(result.page)
    await result.page.clock.runFor(1200)
    assert.equal(await result.page.locator('#pause').isDisabled(), true)
    await result.page.locator('#pause').dispatchEvent('click')
    assert.equal(await visible(result.page, '#pauseMask'), false)
    assert.equal(await result.page.locator('#overTitle').textContent(), '时间到！')
  } finally { await result.context.close() }
})

function comboRun(overrides = {}) {
  const cells = Array.from({ length: 24 }, (_, i) => {
    const x = i % 4 * 2 + 1, y = Math.floor(i / 4) + 1
    return [[x,y,'🍋'],[x+1,y,'🍋']]
  }).flat()
  return savedRun(cells, overrides)
}

async function matchPair(page, index) {
  const x = index % 4 * 2 + 1, y = Math.floor(index / 4) + 1
  await tile(page, x, y).click()
  await tile(page, x + 1, y).click()
}

test('combo praise grows briefly at board center, escalates at milestones and never intercepts tiles', async () => {
  const { page, context } = await openGame(saveStorage(comboRun()), { clock: true })
  try {
    await continueRun(page)
    await matchPair(page, 0)
    await matchPair(page, 1)
    assert.equal(await page.locator('#comboWord').count(), 1, 'a reusable praise layer exists')
    assert.equal(await page.locator('#comboWord').textContent(), '', 'ordinary matches do not spam praise')
    await matchPair(page, 2)
    assert.equal(await page.locator('#comboWord').textContent(), 'Great!')
    const reward = page.locator('#comboReward')
    const initial = await reward.evaluate((el) => {
      const s = getComputedStyle(el)
      return { transform:s.transform, opacity:+s.opacity, duration:s.transitionDuration, pointer:s.pointerEvents }
    })
    assert.equal(initial.pointer, 'none')
    assert.equal(initial.duration, '0.2s')
    assert.ok(initial.opacity < 1, 'praise fades in instead of appearing at full opacity')
    await page.waitForTimeout(260)
    assert.equal(await reward.evaluate((el) => getComputedStyle(el).opacity), '1')
    assert.equal(await reward.evaluate((el) => getComputedStyle(el).transform), 'matrix(1, 0, 0, 1, 0, 0)')
    const bounds = await reward.boundingBox(), boardBounds = await page.locator('#board').boundingBox()
    assert.ok(Math.abs(bounds.x + bounds.width / 2 - boardBounds.x - boardBounds.width / 2) < 1)
    assert.ok(Math.abs(bounds.y + bounds.height / 2 - boardBounds.y - boardBounds.height / 2) < 1,
      'the short praise appears at board center without a mask')
    assert.equal(await page.locator('#score').textContent(), '450', 'praise adds no extra points')
    for (let i = 3; i < 6; i++) await matchPair(page, i)
    assert.equal(await page.locator('#comboWord').textContent(), 'Excellent!')
    for (let i = 6; i < 9; i++) await matchPair(page, i)
    assert.equal(await page.locator('#comboWord').textContent(), 'Unbelievable!')
    assert.equal(await page.locator('#comboReward').count(), 1, 'rapid milestones never stack banners')
    await matchPair(page, 9)
    assert.equal(await tile(page, 3, 3).count(), 1, 'the next pair remains clickable')
    await page.clock.runFor(479)
    assert.equal(await reward.evaluate((el) => el.classList.contains('on')), true, 'praise remains until its exit begins')
    assert.equal(await page.locator('#comboWord').textContent(), 'Unbelievable!')
    await page.clock.runFor(1)
    assert.equal(await reward.evaluate((el) => el.classList.contains('on')), false, 'praise exits at 480ms')
    assert.equal(await page.locator('#comboWord').textContent(), 'Unbelievable!', 'the word remains during its fade')
    await page.clock.runFor(159)
    assert.equal(await page.locator('#comboWord').textContent(), 'Unbelievable!', 'the word is retained until fade completion')
    await page.clock.runFor(1)
    assert.equal(await page.locator('#comboWord').textContent(), '', 'praise text clears at 640ms')
    await page.clock.runFor(3100)
    await matchPair(page, 10)
    assert.equal(await page.locator('#comboWord').textContent(), '', 'a broken combo restarts without high-tier praise')
    assert.equal(await page.locator('#scoreLabel').textContent(), '得分')
  } finally { await context.close() }
})

test('combo voices follow milestone tiers, replace one voice and respect the sound switch', async () => {
  const { page, context } = await openGame(saveStorage(comboRun()), { clock: true })
  try {
    await page.evaluate(() => {
      window.__voiceEvents = []
      window.__voiceNodes = new Set()
      HTMLMediaElement.prototype.play = function () {
        window.__voiceNodes.add(this)
        window.__voiceEvents.push({type:'play', src:this.src, volume:this.volume})
        return Promise.resolve()
      }
      HTMLMediaElement.prototype.pause = function () { window.__voiceEvents.push({type:'pause'}) }
    })
    await continueRun(page)
    for (let i = 0; i < 3; i++) await matchPair(page, i)
    let plays = await page.evaluate(() => window.__voiceEvents.filter(e=>e.type==='play'))
    assert.equal(plays.length, 1, 'Great plays its embedded voice at three matches')
    assert.match(plays[0].src, /^data:audio\/mpeg;base64,/, 'voice works without a server asset or CDN')
    for (let i = 3; i < 9; i++) await matchPair(page, i)
    plays = await page.evaluate(() => window.__voiceEvents.filter(e=>e.type==='play'))
    assert.equal(plays.length, 3)
    assert.equal(new Set(plays.map(p=>p.src)).size, 3, 'each tier has its matching voice clip')
    assert.equal(await page.evaluate(() => window.__voiceNodes.size), 1, 'only one voice player exists')
    const events = await page.evaluate(() => window.__voiceEvents)
    for (let i=0;i<events.length;i++) if (events[i].type==='play' && i>0) {
      assert.equal(events[i-1].type, 'pause', 'a new tier stops the old voice before playing')
    }
    assert.ok(plays.every(p=>p.volume>0 && p.volume<=0.8))
    await page.click('#settingsOpen')
    await page.click('#mute')
    await closeSettings(page)
    for (let i = 9; i < 15; i++) await matchPair(page, i)
    assert.equal(await page.locator('#comboWord').textContent(), 'Unbelievable!', 'muting audio does not hide visual praise')
    assert.equal(await page.evaluate(() => window.__voiceEvents.filter(e=>e.type==='play').length), 3, 'muted milestones never play a voice')
    await page.click('#pause')
    assert.equal(await page.evaluate(() => window.__voiceEvents.at(-1).type), 'pause')
  } finally { await context.close() }
})

test('combo praise respects reduced motion and stays within a narrow board', async () => {
  const { page, context } = await openGame(saveStorage(comboRun()),
    { clock:true, reducedMotion:'reduce', viewport:{width:320,height:640} })
  try {
    await continueRun(page)
    for (let i=0;i<9;i++) await matchPair(page,i)
    assert.equal(await page.locator('#comboWord').textContent(), 'Unbelievable!')
    const style = await page.locator('#comboReward').evaluate(el=>({
      transform:getComputedStyle(el).transform, transition:getComputedStyle(el).transitionProperty
    }))
    assert.equal(style.transform,'none','reduced motion removes scale and displacement')
    assert.equal(style.transition,'opacity')
    const box=await page.locator('#comboReward').boundingBox(), board=await page.locator('#board').boundingBox()
    assert.ok(box.x>=board.x && box.x+box.width<=board.x+board.width, 'longest praise fits at 320px')
    const next=await tile(page,3,3).boundingBox()
    const hit=await page.evaluate(({x,y})=>document.elementFromPoint(x,y)?.closest('button')?.classList.contains('tile'),
      {x:next.x+next.width/2,y:next.y+next.height/2})
    assert.equal(hit,true,'the centered praise does not intercept the next tile')
    await matchPair(page,9)
    await page.clock.runFor(640)
    assert.equal(await page.locator('#comboWord').textContent(),'')
  } finally { await context.close() }
})

test('combo praise is cleared on pause, help, shuffle, restart, timeout and level completion', async () => {
  for (const action of ['pause','rule','settingsOpen','shuffle','restart','timeout','complete']) {
    const {page,context}=await openGame(saveStorage(comboRun()),{clock:true})
    try {
      await continueRun(page)
      for(let i=0;i<3;i++) await matchPair(page,i)
      assert.equal(await page.locator('#comboWord').textContent(),'Great!')
      if(action==='timeout') await page.clock.runFor(51000)
      else if(action==='complete') for(let i=3;i<24;i++) await matchPair(page,i)
      else await page.click(`#${action}`)
      assert.equal(await page.locator('#comboWord').textContent(),'',`${action} clears stale praise`)
      assert.equal(await page.locator('#comboReward').evaluate(el=>el.classList.contains('on')),false)
      await page.clock.runFor(1000)
      assert.equal(await page.locator('#comboWord').textContent(),'',`${action} has no delayed resurrection`)
    } finally {await context.close()}
  }
})

test('embedded combo voices decode and play offline from the single HTML file', async () => {
  const {page,context}=await openGame(saveStorage(comboRun()),{clock:true})
  try {
    await context.unroute('**/*')
    await context.setOffline(true)
    await page.goto(`file://${resolve(ROOT,'src/index.html')}`)
    await page.evaluate(()=>{
      const play=HTMLMediaElement.prototype.play
      HTMLMediaElement.prototype.play=function(){window.__nativeVoice=this;return play.call(this)}
    })
    await continueRun(page)
    const samples=[]
    for(let i=0;i<9;i++){
      await matchPair(page,i)
      if((i+1)%3)continue
      await page.waitForFunction(()=>window.__nativeVoice?.readyState>=2 &&
        !window.__nativeVoice.paused && window.__nativeVoice.currentTime>0)
      const sample=await page.evaluate(async()=>{
        const voice=window.__nativeVoice
        const ac=new AudioContext()
        try {
          const data=await (await fetch(voice.src)).arrayBuffer()
          const buffer=await ac.decodeAudioData(data)
          const channel=buffer.getChannelData(0)
          let peak=0;for(const x of channel)peak=Math.max(peak,Math.abs(x))
          return {duration:buffer.duration,channels:buffer.numberOfChannels,peak,error:voice.error?.code||0,source:voice.src.slice(0,23)}
        } finally {await ac.close()}
      })
      assert.ok(sample.duration>0.4 && sample.duration<1.6)
      assert.ok(sample.peak>0.05 && sample.peak<=1, `decoded voice contains a real bounded waveform: ${JSON.stringify(sample)}`)
      assert.equal(sample.error,0)
      assert.equal(sample.source,'data:audio/mpeg;base64,')
      samples.push(sample)
    }
    assert.equal(samples.length,3)
    assert.equal(new Set(samples.map(s=>s.duration)).size,3)
    await page.click('#pause')
    assert.equal(await page.evaluate(()=>window.__nativeVoice.paused),true,'pausing stops the actual native voice')
  } finally {await context.close()}
})

test('left props, right options and three bottom actions fit narrow and short viewports before scrolling', async () => {
  for (const [width, height] of [[320,640],[360,640],[420,640],[1000,420]]) {
    const { page, context } = await openGame({ 'qtgame-onet-tutorial-v1': '1' },
      { clock: true, viewport: { width, height } })
    try {
      assert.deepEqual(await page.locator('.tools > button').evaluateAll((els) => els.map((el) => el.id)),
        ['endGame', 'pause', 'restart'])
      assert.deepEqual(await page.locator('.play-tools > button').evaluateAll(es=>es.map(e=>e.id)),['hint','shuffle'])
      assert.deepEqual(await page.locator('.side-tools > button').evaluateAll((els) => els.map((el) => el.id)),
        ['rule', 'settingsOpen'])
      const field = await page.locator('.field').boundingBox()
      for(const id of ['hint','shuffle']){
        const box=await page.locator(`#${id}`).boundingBox()
        assert.ok(box.x+box.width<=field.x,`${id} sits left of the playable tiles`)
      }
      for(const selector of ['header','#board','.tools']){
        const box=await page.locator(selector).boundingBox()
        assert.ok(box.y>=0 && box.y+box.height<=height,`${selector} fits the initial viewport without scroll`)
      }
      for (const id of ['rule','settingsOpen']) {
        const box = await page.locator(`#${id}`).boundingBox()
        assert.ok(box.x >= field.x + field.width, `${id} sits to the right of the playable tiles`)
        assert.ok(box.x + box.width <= width && box.y >= 0 && box.y + box.height <= height)
        assert.ok(box.width >= 32 && box.height >= 40, `${id} remains a usable touch target`)
      }
      await page.click('#pause')
      for (const id of ['pause','resume','restart']) {
        const box = await page.locator(`#${id}`).boundingBox()
        assert.ok(box.x >= 0 && box.x + box.width <= width, `${id} fits ${width}px width`)
        assert.ok(box.y >= 0 && box.y + box.height <= height, `${id} fits ${height}px height`)
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
      await page.clock.runFor(10000)
      assert.equal(await page.locator('#time').textContent(), '75s')
    } finally { await context.close() }
  }
})

test('settings pause time and group sound controls; props remain left and restart last', async () => {
  const { page, context } = await openGame({ 'qtgame-onet-tutorial-v1': '1' })
  try {
    assert.deepEqual(await page.locator('.tools > button').evaluateAll((els) => els.map((el) => el.id)),
      ['endGame', 'pause', 'restart'])
    assert.match(await page.locator('#hint').textContent(), /提示/)
    assert.match(await page.locator('#shuffle').textContent(), /洗牌/)
    assert.equal(await visible(page, '#mute'), false)
    assert.equal(await page.locator('#adHintText').count(), 0)
    assert.equal(await visible(page, '#adline'), false)
    await page.click('#settingsOpen')
    const time = await page.locator('#time').textContent()
    await page.waitForTimeout(1200)
    assert.equal(await page.locator('#time').textContent(), time)
    await page.click('#mute')
    await page.click('#bgm')
    assert.equal(await page.locator('#mute').textContent(), '音效：关')
    assert.equal(await page.locator('#bgm').textContent(), '音乐：关')
    await closeSettings(page, { escape: true })
    await page.waitForFunction((paused) => document.querySelector('#time').textContent !== paused, time,
      { timeout: 4000 })
    assert.equal(await page.evaluate(() => localStorage.getItem('qtgame-onet-muted')), '1')
    assert.equal(await page.evaluate(() => localStorage.getItem('qtgame-onet-bgm')), '0')
  } finally {
    await context.close()
  }
})

test('first visit offers one combined practice board; skip starts play and rules preserve the run', async () => {
  const { page, context } = await openGame()
  try {
    assert.equal(await visible(page, '#tutorial'), true, 'first visit must show the interactive tutorial')
    assert.equal(await page.locator('#tutorialTiles button').count(), 17, 'all five exercises share one board')
    assert.equal(await page.locator('#tutorialTiles .guide-next').count(), 1, 'the next target is highlighted')
    for (const sym of ['🍋','🍉','🍓','🍇','🍎']) {
      assert.equal(await page.locator(`#tutorialTiles button[aria-label="${sym}"]`).count(), 2)
    }
    assert.equal(await page.evaluate(() => localStorage.getItem('qtgame-onet-save')), null, 'practice must not start a timed run')
    await page.click('#tutorialSkip')
    assert.equal(await visible(page, '#tutorial'), false)
    assert.equal(await page.locator('#tiles .tile').count(), 48)
    await page.click('#rule')
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('qtgame-onet-save')))
    const time = await page.locator('#time').textContent()
    await page.waitForTimeout(1200)
    assert.equal(await page.locator('#time').textContent(), time, 'rules pause the clock')
    await page.click('#tutorialSkip')
    const resumed = await page.evaluate(() => JSON.parse(localStorage.getItem('qtgame-onet-save')))
    assert.deepEqual(resumed.grid, saved.grid)
    assert.equal(resumed.score, saved.score)
    assert.equal(resumed.hints, saved.hints)
    assert.equal(resumed.shuffles, saved.shuffles)
    assert.equal(await page.locator('#tiles .tile').count(), 48)
    await page.reload()
    assert.equal(await visible(page, '#tutorial'), false, 'skipping is remembered')
    assert.equal(pageErrors.length, 0, pageErrors.join('\n'))
  } finally {
    await context.close()
  }
})

test('practice successful links fade and disappear on the gameplay timeline', async () => {
  const { page, context } = await openGame({}, { clock: true })
  try {
    await page.click('#tutorialTiles button >> nth=0')
    await page.click('#tutorialTiles button >> nth=1')
    const line = page.locator('#tutorialPaths polyline')
    assert.equal(await line.count(), 1)
    assert.equal(await line.evaluate((el) => getComputedStyle(el).transitionDuration), '0.24s',
      'practice must use the same opacity transition as gameplay')
    await page.clock.runFor(239)
    assert.equal(await line.evaluate((el) => el.classList.contains('out')), false)
    await page.clock.runFor(1)
    assert.equal(await line.evaluate((el) => el.classList.contains('out')), true,
      'both practice and gameplay start fading at 240ms')
    await page.clock.runFor(299)
    assert.equal(await line.count(), 1)
    await page.clock.runFor(1)
    assert.equal(await line.count(), 0, 'practice removes the line at 540ms without clicking Next')
    assert.equal(await visible(page, '#tutorialDone'), false, 'intermediate lessons advance without a Next button')
    await page.clock.runFor(260)
    assert.equal(await page.locator('#tutorialTitle').textContent(), '教学 2/5')
    assert.equal(await page.locator('#tutorialPaths polyline').count(), 0, 'the next highlighted exercise starts clear')
    await page.click('#tutorialTiles button[aria-label="🍉"] >> nth=0')
    await page.click('#tutorialTiles button[aria-label="🍉"] >> nth=1')
    await page.click('#tutorialSkip')
    assert.equal(await page.locator('#tutorialPaths polyline').count(), 0, 'closing rules clears the outgoing line')
  } finally { await context.close() }
})

test('combined practice highlights five exercises and praises only successful connections without combos', async () => {
  const { page, context } = await openGame({}, {clock:true})
  try {
    await page.evaluate(()=>{
      window.__tutorialVoices=[]
      window.__futureApple=document.querySelector('#tutorialTiles button[aria-label="🍎"]')
      HTMLMediaElement.prototype.play=function(){window.__tutorialVoices.push(this.src);return Promise.resolve()}
      HTMLMediaElement.prototype.pause=function(){}
    })
    const words=['Great!','Excellent!','','Excellent!','Unbelievable!']
    const voiceCounts=[1,2,2,3,4]
    for (const [index, sym] of ['🍋', '🍉', '🍓', '🍇', '🍎'].entries()) {
      assert.equal(await page.locator('#tutorialTitle').textContent(), `教学 ${index + 1}/5`)
      await page.clock.runFor(4100)
      assert.equal(await page.locator('#tutorialTitle').textContent(), `教学 ${index + 1}/5`, 'idle time never advances practice')
      assert.equal(await page.locator('#tutorialTiles .guide-next').count(),1)
      assert.equal(await page.locator('#tutorialTiles .guide-next').getAttribute('aria-label'),sym)
      assert.equal(await page.evaluate(()=>window.__futureApple===document.querySelector('#tutorialTiles button[aria-label="🍎"]')),true,
        'unplayed exercises retain their original DOM and arrangement')
      const pair = page.locator(`#tutorialTiles button[aria-label="${sym}"]`)
      if (sym === '🍎') {
        await pair.first().click()
        assert.equal(await pair.first().evaluate((el) => el.classList.contains('frozen')), false)
        assert.equal(await pair.first().evaluate((el) => el.classList.contains('on')), false, 'breaking ice is not selection')
        assert.equal(await page.evaluate(()=>window.__tutorialVoices.length),3,'breaking ice alone does not finish the lesson')
      }
      await pair.first().click()
      assert.equal(await pair.last().evaluate(el=>el.classList.contains('guide-next')),true,'the second click is highlighted')
      await pair.last().click()
      assert.equal(await visible(page, '#tutorialDone'), false, 'no per-lesson Next button')
      assert.equal(await page.locator('#tutorialWord').textContent(),words[index])
      assert.equal(await page.evaluate(()=>window.__tutorialVoices.length),voiceCounts[index], 'only a successful connection gets a praise voice')
      assert.equal(await page.locator('#tutorialTiles .tile.on').count(),0)
      assert.equal(await page.locator('#tutorialPaths polyline').count(), 1)
      if (sym === '🍓') {
        assert.equal(await page.locator('#tutorialReward').evaluate(el=>el.classList.contains('on')),false,'a rejected connection must not display praise')
        assert.equal(await page.locator('#tutorialPaths .blocked').count(), 1)
        assert.ok(await page.locator('#tutorialTiles .blocker').count() > 0)
        assert.equal(await pair.locator('.gone').count(),0)
        assert.equal(await pair.evaluateAll(els=>els.every(el=>!el.classList.contains('gone'))),true,'the blocked pair is never falsely removed')
      } else {
        assert.equal(await pair.evaluateAll(els=>els.every(el=>el.classList.contains('gone'))),true)
        const points=(await page.locator('#tutorialPaths polyline').getAttribute('points')).split(' ').map(v=>v.split(',').map(Number))
        if(sym==='🍋')assert.equal(points.length,2)
        if(sym==='🍉')assert.ok(points.length>=3 && points.length<=4)
        if(sym==='🍇')assert.ok(points.some(([x,y])=>x===0.5 || x===9.5 || y===0.5 || y===7.5),'outside lesson actually uses the outside lane')
      }
      assert.equal(await page.locator('#score').textContent(), '0')
      assert.equal(await page.evaluate(() => localStorage.getItem('qtgame-onet-save')), null)
      if(index===0){
        const reward=page.locator('#tutorialReward')
        assert.equal(await reward.evaluate(el=>getComputedStyle(el).pointerEvents),'none')
        await page.waitForTimeout(240)
        const box=await reward.boundingBox(),board=await page.locator('#tutorialBoard').boundingBox()
        assert.ok(Math.abs(box.x+box.width/2-board.x-board.width/2)<1)
        assert.ok(Math.abs(box.y+box.height/2-board.y-board.height/2)<1)
        await page.clock.runFor(479)
        assert.equal(await reward.evaluate(el=>el.classList.contains('on')),true)
        await page.clock.runFor(1)
        assert.equal(await reward.evaluate(el=>el.classList.contains('on')),false)
        assert.equal(await page.locator('#tutorialWord').textContent(),'Great!')
        await page.clock.runFor(159)
        assert.equal(await page.locator('#tutorialWord').textContent(),'Great!')
        await page.clock.runFor(1)
        assert.equal(await page.locator('#tutorialWord').textContent(),'')
        await page.clock.runFor(160)
      }else await page.clock.runFor(800)
      assert.equal(await page.locator('#tutorialWord').textContent(),'')
      assert.equal(await page.locator('#tutorialPaths polyline').count(),0)
    }
    const voices=await page.evaluate(()=>window.__tutorialVoices)
    assert.equal(new Set(voices).size,3)
    assert.equal(voices.length,4)
    assert.equal(voices[1],voices[2])
    assert.equal(await visible(page,'#tutorialDone'),true)
    await page.click('#tutorialDone')
    assert.equal(await visible(page, '#tutorial'), false)
    assert.equal(await page.locator('#tiles .tile').count(), 48)
    assert.equal(await page.locator('#hintLeft').textContent(), '3')
  } finally {
    await context.close()
  }
})

test('combined practice ignores future targets, deselects cleanly and cannot skip with a stale completion click', async () => {
  const {page,context}=await openGame({},{clock:true})
  try {
    const lemons=page.locator('#tutorialTiles button[aria-label="🍋"]')
    const apple=page.locator('#tutorialTiles button[aria-label="🍎"]').first()
    assert.equal(await apple.isDisabled(),true)
    await apple.dispatchEvent('click')
    await page.locator('#tutorialDone').dispatchEvent('click')
    assert.equal(await page.locator('#tutorialTitle').textContent(),'教学 1/5')
    assert.equal(await page.locator('#tutorialTiles .tile.on').count(),0)
    assert.equal(await apple.evaluate(el=>el.classList.contains('frozen')),true)
    await lemons.first().click();await lemons.first().click()
    assert.equal(await page.locator('#tutorialTiles .tile.on').count(),0)
    assert.equal(await lemons.first().evaluate(el=>el.classList.contains('guide-next')),true)
    assert.equal(await page.locator('#tutorialWord').textContent(),'')
    await lemons.first().click();await lemons.last().click()
    await lemons.last().dispatchEvent('click')
    await apple.dispatchEvent('click')
    await page.locator('#tutorialDone').dispatchEvent('click')
    await page.clock.runFor(799)
    assert.equal(await page.locator('#tutorialTitle').textContent(),'教学 1/5','a completion cannot advance twice')
    await page.clock.runFor(1)
    assert.equal(await page.locator('#tutorialTitle').textContent(),'教学 2/5')
    assert.equal(await page.locator('#tutorialTiles .guide-next').getAttribute('aria-label'),'🍉')
  } finally {await context.close()}
})

test('combined practice cancellation stops praise, voice and pending advancement without touching a paused run', async () => {
  const storage=saveStorage(savedRun([[2,3,'🍋'],[6,3,'🍋'],[2,5,'🍎'],[6,5,'🍎']],{score:700,hints:2,shuffles:1}))
  const {page,context}=await openGame(storage,{clock:true})
  try {
    await continueRun(page);await page.click('#pause')
    const saved=await page.evaluate(()=>localStorage.getItem('qtgame-onet-save'))
    await page.evaluate(()=>{
      window.__guideEvents=[]
      HTMLMediaElement.prototype.play=function(){window.__guideEvents.push('play');return Promise.resolve()}
      HTMLMediaElement.prototype.pause=function(){window.__guideEvents.push('pause')}
    })
    await page.click('#rule')
    const lemons=page.locator('#tutorialTiles button[aria-label="🍋"]')
    await lemons.first().click();await lemons.last().click()
    assert.equal(await page.locator('#tutorialWord').textContent(),'Great!')
    assert.equal(await page.evaluate(()=>window.__guideEvents.includes('play')),true)
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('#tutorialWord').textContent(),'')
    assert.equal(await page.evaluate(()=>window.__guideEvents.at(-1)),'pause')
    assert.equal(await visible(page,'#pauseMask'),true)
    await page.click('#rule')
    await page.clock.runFor(1000)
    assert.equal(await page.locator('#tutorialTitle').textContent(),'教学 1/5','a previous session cannot advance a reopened guide')
    assert.equal(await page.locator('#tutorialWord').textContent(),'')
    await page.click('#tutorialSkip')
    assert.equal(await page.evaluate(()=>localStorage.getItem('qtgame-onet-save')),saved)
    assert.equal(await page.locator('#score').textContent(),'700')
    assert.equal(await visible(page,'#pauseMask'),true)
  } finally {await context.close()}
})

test('muted reduced-motion practice keeps static highlighting and visual praise on narrow and short screens', async () => {
  for(const [width,height] of [[320,640],[1000,420]]){
    const {page,context}=await openGame({'qtgame-onet-muted':'1'},{clock:true,reducedMotion:'reduce',viewport:{width,height}})
    try {
      await page.evaluate(()=>{window.__guidePlays=0;HTMLMediaElement.prototype.play=function(){window.__guidePlays++;return Promise.resolve()}})
      const exit=await page.locator('#tutorialSkip').boundingBox()
      assert.ok(exit.y>=0 && exit.y+exit.height<=height)
      assert.equal(await page.locator('#tutorialTiles .guide-next i').evaluate(el=>getComputedStyle(el).animationName),'none')
      const lemons=page.locator('#tutorialTiles button[aria-label="🍋"]')
      await lemons.first().click();await lemons.last().click()
      assert.equal(await page.locator('#tutorialWord').textContent(),'Great!')
      const style=await page.locator('#tutorialReward').evaluate(el=>({transform:getComputedStyle(el).transform,pointer:getComputedStyle(el).pointerEvents}))
      assert.deepEqual(style,{transform:'none',pointer:'none'})
      assert.equal(await page.evaluate(()=>window.__guidePlays),0)
      await page.clock.runFor(800)
      const box=await page.locator('#tutorialTiles .guide-next').boundingBox()
      assert.ok(box.x>=0 && box.x+box.width<=width && box.y>=0 && box.y+box.height<=height)
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
    } finally {await context.close()}
  }
})
