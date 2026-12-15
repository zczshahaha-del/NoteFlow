import { chromium, webkit } from 'playwright'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

const [dir = 'dist/polish', ...targets] = process.argv.slice(2)
const url = pathToFileURL(resolve(dir, 'index.html')).href
const browser = process.env.WEBKIT
  ? await webkit.launch({ executablePath: process.env.WEBKIT })
  : await chromium.launch({ channel: 'chrome' })
const failures = []
const checks = {
  note: '.document-title',
  table: '.tableWrapper',
  outline: '.chapter-rail[data-open=true], .mobile-note-outline-dialog[open]',
  selection: '.selection-ai-button',
  quick: '.nf-selection-edit',
  result: '.nf-selection-edit-result',
  language: '.code-language-floating-popover',
  empty: '.document-empty-state',
  library: '.directory-tree',
  search: '.nf-search-result',
  none: '.nf-search-empty',
  new: '.nf-new-menu',
  folder: '[aria-label="关闭新建文件夹"]',
  actions: '.nf-directory-context-menu',
  move: '[aria-label="关闭移动项目"]',
  delete: '.nf-confirm-dialog',
  chat: '[data-chat-citation]',
  newChat: '.ai-chat-input',
  history: '[aria-label="搜索历史对话"]',
  modes: '.nf-chat-mode-menu',
  draft: '.nf-draft-reading .note-content',
  plan: '[aria-label="关闭目录管理"]',
  brief: '[aria-label="关闭正文补充要求"]',
  save: '[role=dialog][aria-label="保存为笔记"]',
  edit: '.nf-edit-document',
  diff: '.nf-edit-pane-original',
  changes: '.nf-edit-diff',
  revisions: '.nf-edit-revision',
  login: '[data-cloth-ready=true]',
  register: '.auth-form[data-mode=register]',
  password: 'input[type=password]',
  reset: '.auth-form[data-mode=reset]',
  code: '[name=code]',
  account: '.nf-account-popover[data-open=true]',
  settings: '.nf-email-address',
  email: '.nf-email-settings input',
  appearance: '.nf-segment',
  memory: '.nf-switch',
  summary: '.nf-memory-reader article',
  manage: '.nf-summary-field textarea',
  data: '.nf-settings-trash-entry',
  trash: '.nf-trash-record',
  site: '.write-intro .screen video',
}
async function createPage(width, height, reducedMotion = 'reduce') {
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion })
  page.setDefaultTimeout(11000)
  await page.route(/^https?:/, (route) => {
    failures.push(route.request().url())
    return route.abort()
  })
  page.on('pageerror', (e) => failures.push(e.stack?.slice(0, 360) || e.message))
  page.on('console', async (m) => {
    if (m.type() === 'error' || m.text().includes('登录动画不可用')) {
      failures.push(m.text().slice(0, 120))
      console.log(
        'console',
        width,
        m.text().slice(0, 210),
        await m
          .args()[1]
          ?.evaluate((e) => e.stack)
          .catch(() => null),
      )
    }
  })
  return page
}
async function check(page, scene, refined = true) {
  const iframe = page.frameLocator('iframe')
  if (scene !== 'site')
    await iframe.locator('body[data-ready="' + scene + '"]').waitFor({ state: 'attached' })
  if (['login', 'password', 'register', 'code', 'reset'].includes(scene))
    await iframe.locator('[data-cloth-ready=true]').waitFor()
  await iframe.locator(checks[scene]).first().waitFor({ state: 'visible' })
  const frame = page.frames()[1]
  const info = await frame.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - innerWidth,
    refined: document.documentElement.hasAttribute('data-refined'),
    text: document.body.innerText.length,
    width: innerWidth,
  }))
  assert.ok(info.text > 10 && info.overflow <= 1 && info.refined === refined, JSON.stringify(info))
  if (scene === 'site')
    assert.ok(
      await frame
        .locator('.brand img')
        .first()
        .evaluate((img) => img.naturalWidth > 0),
    )
  if (scene === 'note' && info.width >= 768) {
    await frame.waitForFunction(() => {
      const box = (s) => document.querySelector(s).getBoundingClientRect()
      return (
        Math.hypot(
          box('.library-launcher').x - box('.library-toggle-slot').x,
          box('.library-launcher').y - box('.library-toggle-slot').y,
        ) < 2
      )
    })
  }
  return frame
}

async function swap(page, refined) {
  await page.locator(refined ? '#refined' : '#original').click()
  await page
    .frameLocator('iframe')
    .locator(refined ? 'html[data-refined]' : 'html:not([data-refined])')
    .waitFor({ state: 'attached' })
}

async function sweep(width, height, dark, group) {
  const page = await createPage(width, height)
  await page.goto(url + (dark ? '#note/dark' : ''))
  const scenes = await page.locator('option').evaluateAll((options) => options.map((o) => o.value))
  assert.deepEqual(new Set(scenes), new Set(Object.keys(checks)))
  let passed = 0
  for (const scene of group ?? scenes) {
    try {
      if ((await page.locator('#pages').inputValue()) !== scene) await page.selectOption('#pages', scene)
      const frame = await check(page, scene)
      if (scene !== 'site')
        assert.equal(await frame.locator('html').evaluate((el) => el.classList.contains('theme-dark')), dark)
      await swap(page, false)
      await check(page, scene, false)
      await swap(page, true)
      passed++
    } catch (e) {
      const error = await page
        .frames()[1]
        ?.evaluate(() => [
          document.body.dataset.error ?? document.body.innerText.slice(-100),
          document.querySelector('main')?.dataset,
        ])
        .catch(() => null)
      console.log('FAIL', width, scene, e.message.slice(0, 235), error)
      failures.push([width, scene])
    }
  }
  console.log('views', width, height, dark ? 'dark' : 'light', passed, 'both versions')
  await page.close()
}

async function capture(spec) {
  const [key, w, h] = spec.split(':')
  const width = Number(w) || 1360
  const page = await createPage(width, Number(h) || 880)
  await page.goto(url + '#' + key)
  const frame = await check(page, key.split('/')[0], !key.includes('original'))
  await frame.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(460)
  const path = join(dir, key.replaceAll('/', '-') + '-' + width + '.jpg')
  await page.locator('iframe').screenshot({ path, quality: 95 })
  console.log('captured', spec)
  await page.close()
}

async function interactions() {
  const page = await createPage(1440, 920, 'no-preference')
  await page.goto(url)
  const frame = await check(page, 'note')
  const editor = frame.locator('.ProseMirror').first()
  await editor.click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.insertText('位置保留')
  await frame.locator('.document-scroll').evaluate((el) => (el.scrollTop = 280))
  const style = () => frame.locator('.document-title').evaluate((el) => getComputedStyle(el).fontSize)
  const size = await style()
  const scroll = () => frame.locator('.document-scroll').evaluate((el) => el.scrollTop)
  const before = await scroll()
  await swap(page, false)
  assert.notEqual(await style(), size)
  assert.ok((await editor.innerText()).includes('位置保留'))
  assert.ok(Math.abs((await scroll()) - before) < 80)
  await swap(page, true)
  await frame.locator('button[aria-label="展开 AI 助手"]').click()
  await frame.locator('.ai-chat-input').fill('尚未发送的草稿')
  await swap(page, false)
  assert.equal(await frame.locator('.ai-chat-input').inputValue(), '尚未发送的草稿')
  await frame.locator('button[aria-label="收起 AI 助手"]').click()
  await swap(page, true)
  await frame.locator('[aria-label="消息队列与重试"]').click()
  await frame.locator('.ProseMirror').getByText('消费失败').waitFor()
  await page.selectOption('#pages', 'email')
  const account = await check(page, 'email')
  const field = account.locator('.nf-email-settings input').first()
  await field.fill('demo@example.invalid')
  await swap(page, false)
  assert.equal(await field.inputValue(), 'demo@example.invalid')
  await swap(page, true)
  await page.selectOption('#pages', 'login')
  const login = await check(page, 'login')
  await login.locator('.cl-scene[data-entrance=ready]').waitFor({ timeout: 26000 })
  const button = await login.locator('.cl-enter').boundingBox()
  const x = button.x + button.width / 2,
    y = button.y - 38
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 40, y + 32, { steps: 12 })
  await page.mouse.up()
  await login.locator('[data-last-action="拖动后松手"]').waitFor()
  const mail = login.locator('input[name=email]')
  await mail.fill('demo@example.invalid')
  await swap(page, false)
  assert.equal(await mail.inputValue(), 'demo@example.invalid')
  await login.locator('.cl-enter').click()
  await login.locator('input[name=code]').fill('123456')
  if (await login.locator('.cl-enter').isVisible()) await login.locator('.cl-enter').click()
  await login.locator('.document-title').waitFor()
  await page.close()
  console.log('PASS editor, scroll, AI, navigation, settings, login physics, test authentication')
}

try {
  if (targets.length) {
    for (const spec of targets) await capture(spec)
  } else if (process.env.INTERACTIONS) {
    await interactions()
  } else {
    await Promise.all([
      sweep(1440, 920, false),
      sweep(390, 860, true),
      sweep(320, 710, false, [
        'note',
        'library',
        'login',
        'password',
        'search',
        'chat',
        'settings',
        'draft',
        'diff',
        'site',
      ]),
      sweep(768, 920, false, ['note', 'outline', 'chat', 'history', 'memory', 'trash', 'diff']),
    ])
    await interactions()
  }
} finally {
  await browser.close()
}
assert.deepEqual(failures, [])
