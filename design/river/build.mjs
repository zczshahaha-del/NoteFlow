import { groups } from './scenes.js'
import { build } from 'vite'
import { chromium } from 'playwright'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolve, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

const root = dirname(fileURLToPath(import.meta.url))
const dest = resolve(
  process.argv.slice(2).find((arg) => !arg.startsWith('-')) || join(tmpdir(), 'noteflow-river'),
)
if ([root, resolve(root, '../..'), resolve(root, '../../website')].includes(dest))
  throw new Error('请指定单独的预览输出目录')
await mkdir(dest, { recursive: true })
const { output } = await build({
  root,
  configFile: false,
  envDir: false,
  publicDir: false,
  logLevel: 'warn',
  build: {
    write: false,
    cssCodeSplit: false,
    assetsInlineLimit: 2000000,
    rolldownOptions: {
      checks: { moduleLevelDirective: false },
      input: join(root, 'main.jsx'),
      output: { format: 'iife', codeSplitting: false },
    },
  },
})
const css = output.find((item) => item.fileName.endsWith('.css')).source
const js = output.find((item) => item.type === 'chunk').code
const license = (
  await Promise.all(
    ['lucide-react', 'react', 'react-dom', 'scheduler'].map((pkg) =>
      readFile(join(root, '../../node_modules', pkg, 'LICENSE'), 'utf8'),
    ),
  )
).join('\n\n')
const previews = {}
const render = (start) => `<!DOCTYPE html>
<html lang="zh-CN"><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'">
<title>知流 · NoteFlow 设计预览</title>
<style>${css}</style><div id="root"></div>
<!-- ${license.replaceAll('--', '—')} -->
<script>window.start="${start}";window.previews=${JSON.stringify(previews)};</script>
<script>${js.replace(/<\/script/gi, '<\\/script')}</script></html>`
const index = join(dest, 'index.html')
await writeFile(index, render('login'))
if (!process.argv.includes('--quick')) {
  // Capture the actual prototype for the tour and the product page. No nested iframes or server.
  const browser = await chromium.launch({ channel: process.env.RIVER_BROWSER || 'chrome' })
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 940 }, reducedMotion: 'reduce' })
    page.setDefaultTimeout(8000)
    const errors = []
    page.on('pageerror', (e) => errors.push(e))
    await page.route(/^https?:/, (route) => route.abort())
    for (const name of ['login', 'desk', 'search', 'draft', 'compare', 'memory', 'code']) {
      await page.goto(pathToFileURL(index).href + '#' + name)
      await page.locator('[data-scene="' + name + '"]').waitFor()
      await page.evaluate(async () => {
        await document.fonts.ready
        await Promise.all([...document.images].map((img) => img.decode()))
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      })
      const bytes = await page.screenshot({
        type: 'jpeg',
        quality: name === 'desk' ? 87 : 77,
        animations: 'disabled',
      })
      previews[name] = 'data:image/jpeg;base64,' + bytes.toString('base64')
      if (errors.length) throw errors[0]
    }
  } finally {
    await browser.close()
  }
  const mobile = await readFile(join(root, 'mobile.html'), 'utf8')
  const embedded = render('login').replace(
    '</html>',
    `<script>
    new MutationObserver(()=>{
      const scene=document.querySelector('[data-scene]')?.dataset.scene
      if(scene)parent.postMessage({scene},'*')
    }).observe(document.getElementById('root'),{childList:true})
    </script></html>`,
  )
  await writeFile(
    join(dest, 'mobile.html'),
    mobile
      .replace('/*GROUPS*/[]', () => JSON.stringify(groups))
      .replace('/*PREVIEW*/""', () => JSON.stringify(embedded).replaceAll('<', '\\u003c')),
  )
  for (const start of ['login', 'desk', 'gallery', 'site']) {
    await writeFile(join(dest, start === 'login' ? 'index.html' : start + '.html'), render(start))
  }
}
console.log(index)
