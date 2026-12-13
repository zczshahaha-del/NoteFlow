import assert from 'node:assert/strict'
import { chromium, webkit } from 'playwright'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { groups, preset } from './scenes.js'

const dir = resolve(process.argv[2] || join(tmpdir(), 'noteflow-river'))
const base = pathToFileURL(join(dir, 'index.html')).href
const scenes = ['gallery', ...groups.flatMap(([, _, items]) => Object.keys(items))]
const safari = process.argv.includes('--webkit')
const browser = safari
  ? await webkit.launch({ executablePath: process.env.RIVER_WEBKIT })
  : await chromium.launch({ channel: process.env.RIVER_BROWSER || 'chrome' })
const errors = new Set()
const violations = new Set()
let checks = 0
async function openPage(width, height) {
  const p = await browser.newPage({
    viewport: { width, height },
    hasTouch: width < 760,
    reducedMotion: 'reduce',
  })
  p.setDefaultTimeout(4500)
  p.on('pageerror', (e) => errors.add(e.message))
  p.on('console', (m) => {
    if (m.type() === 'error') errors.add(m.text().slice(0, 120))
  })
  await p.route(/^https?:/, (r) => {
    errors.add('Unexpected remote request')
    return r.abort()
  })
  return p
}
const goto = async (p, scene) => {
  await p.goto(base + '#' + scene)
  await p.locator('[data-scene="' + scene + '"]').waitFor()
}
async function checkScenes(p, width) {
  for (const name of scenes) {
    await goto(p, name)
    const found = await p.evaluate(async () => {
      await document.fonts.ready
      await new Promise((r) => requestAnimationFrame(r))
      const dialogs = [...document.querySelectorAll('dialog[open]')]
      const root = dialogs.at(-1) || document.querySelector('[data-scene]')
      const over = []
      for (const e of [
        root,
        ...root.querySelectorAll(
          'button,header,.article,.entry,.site,.center,.fields,.prefs-body,.prefs-page,.chapter-compact,.writing,.write-head,.review-head,.sheetbar,.sheetfoot,.chapter,.assistant,.library,.intro,.grid,.form',
        ),
      ]) {
        const rect = e.getBoundingClientRect()
        if (!rect.width || !rect.height) continue
        if (rect.left < -1 || rect.right > innerWidth + 1 || e.scrollWidth > e.clientWidth + 2)
          over.push(
            [
              e.className || e.tagName,
              Math.floor(rect.left),
              Math.ceil(rect.right),
              e.scrollWidth,
              e.clientWidth,
            ].join('/'),
          )
      }
      return { over, buttons: root.querySelectorAll('button').length, dialogs: dialogs.length }
    })
    if (!found.buttons || (preset(name).layer && !found.dialogs)) errors.add('missing page ' + name)
    for (const issue of found.over) violations.add(width + ' ' + name + ' ' + issue)
    checks++
  }
}
const click = (p, name) => p.getByRole('button', { name, exact: true }).last().click()
async function flows(p, small) {
  await goto(p, 'login')
  await click(p, '获取验证码')
  await click(p, '登录')
  await p.locator('.note-title').waitFor()
  if (small) await click(p, '打开知流 AI')
  await p.locator('.source').click()
  await p.waitForFunction(() => document.querySelector('.paper')?.scrollTop > 0)
  if (!small) await click(p, '收起知流 AI')
  if (small) await click(p, '展开知识库')
  await p.locator('.find').click()
  await p.locator('.search input').fill('HTTP')
  await p.locator('.search input').press('Enter')
  assert.equal(await p.locator('.note-title').inputValue(), '读懂 HTTP 缓存')
  if (small) await click(p, '展开知识库')
  await click(p, '新建笔记')
  await click(p, '空白笔记')
  await p.locator('.note-title').fill('我的试写')
  await p.locator('#para0').fill('一段试写')
  await click(p, '添加标签')
  await p.locator('dialog input').fill('草稿')
  await p.locator('dialog input').press('Enter')
  await p.keyboard.press('Escape')
  assert.match(await p.locator('.meta').innerText(), /草稿/)
  await goto(p, 'read')
  // Select in a real paragraph. The selection toolbar should keep the range while opening AI.
  await p.locator('#para0').evaluate((el) => {
    const range = document.createRange()
    range.setStart(el.firstChild, 0)
    range.setEnd(el.firstChild, 15)
    getSelection().removeAllRanges()
    getSelection().addRange(range)
    el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
  })
  await click(p, 'AI 改一下')
  await click(p, '替换选区')
  await p.locator('dialog').waitFor({ state: 'hidden' })
  assert.doesNotMatch(await p.locator('#para0').innerText(), /^我先看见了船/)
  await goto(p, 'mind')
  await p.locator('[role=switch]').click()
  assert.equal(await p.locator('[role=switch]').getAttribute('aria-checked'), 'false')
  await click(p, '查看')
  await click(p, '编辑表达偏好')
  await p.locator('textarea[aria-label=记忆内容]').fill('先举例子')
  await click(p, '保存')
  assert.match(await p.locator('dialog').last().innerText(), /先举例子/)
  await click(p, '关闭')
  await goto(p, 'appearance')
  await click(p, '浅色')
  await click(p, '深色')
  await p.locator('html.dark dialog').waitFor()
  await click(p, '浅色')
  await click(p, '关闭')
  await goto(p, 'compare')
  await click(p, '逐行差异')
  await p.locator('.lines').waitFor()
  await click(p, '原文对照')
  await click(p, small ? '应用' : '应用到笔记')
  await p.locator('#para0').waitFor()
  assert.match(await p.locator('#para0').innerText(), /第一眼望过去/)
  await goto(p, 'brief')
  await click(p, '进入草稿')
  await click(p, '管理大纲')
  await p.locator('button[aria-label="下移章节"]').first().click()
  await click(p, '更新大纲')
  assert.match(await p.locator('.chapter h1').innerText(), /为什么先看见小船/)
  await click(p, small ? '保存' : '保存为笔记')
  await click(p, '确认保存')
  assert.equal(await p.locator('.note-title').inputValue(), '读懂山水画的留白')
  await p.locator('.note-title').blur()
  await p.keyboard.press('?')
  await p.locator('.catalog').waitFor()
  await click(p, '深色工作台')
  await p.locator('html.dark .paper').waitFor()
  await goto(p, 'login')
  await click(p, '密码登录')
  await click(p, '忘记密码？')
  await click(p, '获取验证码')
  await click(p, '保存新密码')
  await p.locator('[data-scene=password]').waitFor()
}
async function mobile() {
  const p = await openPage(1280, 860)
  await p.goto(pathToFileURL(join(dir, 'mobile.html')).href)
  const frame = p.frameLocator('iframe')
  // The phone is scaled. Target the visible center using the frame's actual bounding box.
  const tap = async (locator) => {
    await locator.waitFor()
    const outer = await p.locator('iframe').boundingBox()
    const local = await locator.evaluate((button) => {
      const rect = button.getBoundingClientRect()
      return [(rect.x + rect.width / 2) / innerWidth, (rect.y + rect.height / 2) / innerHeight]
    })
    await p.mouse.click(outer.x + local[0] * outer.width, outer.y + local[1] * outer.height)
  }
  await tap(frame.locator('.entry .enter'))
  await frame.locator('[data-scene=verify]').waitFor()
  await tap(frame.locator('.enter'))
  await frame.locator('.article').waitFor()
  for (const w of [320, 430, 390]) {
    await click(p, String(w))
    await click(p, '记忆摘要')
    await frame.locator('.memory-piece').first().waitFor()
    assert.equal(await frame.locator('body').evaluate(() => innerWidth), w)
    const close = frame.getByRole('button', { name: '关闭', exact: true })
    assert.ok(await close.evaluate((b) => b.getBoundingClientRect().right <= innerWidth))
    await tap(close)
    await close.waitFor({ state: 'hidden' })
  }
  await click(p, '原文对照')
  await frame.locator('.after').waitFor()
  await p.close()
  console.log('Mobile preview OK')
}
try {
  if (!process.argv.includes('--layout')) await mobile()
  if (!process.argv.includes('--mobile'))
    for (const [width, height] of [
      [320, 568],
      [390, 844],
      [768, 1024],
      [1024, 710],
      [1280, 800],
      [1440, 920],
    ]) {
      const p = await openPage(width, height)
      await checkScenes(p, width)
      if ([390, 1280].includes(width) && !process.argv.includes('--layout')) await flows(p, width === 390)
      await p.close()
      console.log('Checked', width)
    }
} finally {
  await browser.close()
  console.log(JSON.stringify({ checks, errors: [...errors], layout: [...violations] }))
}
assert.equal(errors.size, 0)
assert.equal(violations.size, 0)
