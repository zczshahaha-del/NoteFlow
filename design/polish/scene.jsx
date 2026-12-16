import React from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '../../src/index.css'
import App from '../../src/App'
import { init } from './fixtures.js'

const scene = window.scene
const auth = init(scene)
const queryClient = new QueryClient({
  defaultOptions: { queries: { refetchOnWindowFocus: false, retry: false } },
})
// The renderer reads the card mesh on mount. Newly attached frames can be 0×0
// for one layout pass, especially when switching quickly from a phone drawer.
const root = document.getElementById('root')
const ready = new ResizeObserver(([entry]) => {
  if (entry.contentRect.width < 1 || entry.contentRect.height < 1) return
  ready.disconnect()
  createRoot(root).render(
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>,
  )
  open()
    .then(() => (document.body.dataset.ready = scene))
    .catch((error) => {
      document.body.dataset.error = error.message
      console.error(error)
    })
})
ready.observe(root)

// Enter each state through production controls, including native dialogs.
const visible = (el) => el.getClientRects().length && !el.closest('[inert],[hidden],[aria-hidden=true]')
async function find(selector, text) {
  const end = performance.now() + 8000
  do {
    const target = [...document.querySelectorAll(selector)].find(
      (el) => visible(el) && (!text || el.textContent.trim() === text),
    )
    if (target) return target
    await new Promise((r) => requestAnimationFrame(r))
  } while (performance.now() < end)
  throw Error(scene + ' missing ' + selector + ' ' + (text || ''))
}
const click = async (s, t) => (await find(s, t)).click()
const button = (t) => click('button', t)
async function type(selector, value) {
  const input = await find(selector)
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}
async function open() {
  await new Promise((r) => requestAnimationFrame(r))
  const phone = matchMedia('(max-width:767px)').matches
  if (auth) {
    if (scene === 'login') return
    await find('#cloth-character-login[data-entered=true]')
    if (scene === 'register') await button('注册')
    if (['password', 'reset'].includes(scene)) await button('密码登录')
    if (scene === 'reset') await button('忘记密码')
    if (scene === 'code') {
      await type('[name=email]', 'lin@example.invalid')
      await click('.cl-enter')
      await find('[name=code]')
    }
    return
  }
  if (['draft', 'plan', 'brief', 'save'].includes(scene)) {
    if (scene === 'plan') await click('button[aria-label="目录管理"]:not(:disabled)')
    if (scene === 'brief') await click('button[aria-label="正文补充要求"]:not(:disabled)')
    if (scene === 'save') {
      await click('button:not(:disabled)', '保存为笔记')
      await find('[role=dialog][aria-label="保存为笔记"]')
    }
    return
  }
  if (['edit', 'diff', 'changes', 'revisions'].includes(scene)) {
    if (['diff', 'changes'].includes(scene)) await button('原文对照')
    if (scene === 'changes') {
      const toggle = await find('.nf-edit-compare-actions button[aria-pressed]')
      if (toggle.getAttribute('aria-pressed') === 'false') toggle.click()
      await button('逐行差异')
    }
    if (scene === 'revisions') await button('版本记录')
    return
  }
  if (scene === 'empty') return
  const editor = await find('[aria-label="笔记正文"]')
  if (scene === 'outline') await click('.mobile-note-outline, .chapter-rail-overview')
  if (scene === 'table') (await find('.ProseMirror h2:nth-of-type(2)')).scrollIntoView({ block: 'start' })
  if (scene === 'language') {
    const trigger = await find('.code-language-trigger')
    trigger.closest('.code-block').scrollIntoView({ block: 'center' })
    trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
  }
  if (['selection', 'quick', 'result'].includes(scene)) {
    const p = await find('.ProseMirror p')
    editor.focus({ preventScroll: true })
    const range = new Range()
    range.selectNodeContents(p)
    const selection = getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
    await find('.selection-ai-button')
    if (scene !== 'selection') await click('.selection-ai-button')
    if (scene === 'result') await click('button[aria-label="润色"]')
  }
  if (['chat', 'history', 'modes', 'newChat'].includes(scene)) {
    await click('[aria-label="展开 AI 助手"]')
    if (scene === 'history') await click('.nf-ai-conversation [aria-haspopup=menu]')
    if (scene === 'modes') await click('.nf-chat-mode')
  }
  const settings = {
    settings: '账号',
    email: '账号',
    appearance: '外观',
    data: '导入与导出',
    trash: '导入与导出',
    memory: '记忆',
    summary: '记忆',
    manage: '记忆',
  }
  if (
    [
      'library',
      'new',
      'folder',
      'actions',
      'move',
      'delete',
      'search',
      'none',
      'account',
      ...Object.keys(settings),
    ].includes(scene)
  ) {
    if (phone) await click('[aria-label="打开知识库"]')
    if (['search', 'none'].includes(scene)) {
      await click('button[aria-label="搜索全部笔记"]')
      await type('input[placeholder="搜索笔记"]', scene === 'search' ? '缓存' : '极地考察')
    }
    if (['new', 'folder'].includes(scene)) await click('button[aria-label="新建"]')
    if (scene === 'folder') await button('新建文件夹')
    if (['actions', 'move', 'delete'].includes(scene)) await click('button[aria-label="文件操作"]')
    if (scene === 'move') await button('移动到')
    if (scene === 'delete') await button('删除')
    if (scene === 'account' || settings[scene]) await click('[aria-label$="的账号菜单"]')
    if (settings[scene]) {
      await button('设置')
      await click('[aria-label="设置分类"] button', settings[scene])
      if (scene === 'email') await button('更换邮箱')
      if (['summary', 'manage'].includes(scene)) await button('查看摘要')
      if (scene === 'manage') {
        await click('button[aria-label="更多记忆操作"]:not(:disabled)')
        await button('编辑段落')
        await click('.nf-paragraph')
      }
      if (scene === 'trash') await click('.nf-settings-trash-entry')
    }
  }
}
