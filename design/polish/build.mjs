// Build the real UI in memory. No Vite dev server, service worker or project .env.
import { mkdir, readFile, writeFile, cp } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve, join } from 'node:path'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import tailwind from '@tailwindcss/vite'

const here = fileURLToPath(new URL('.', import.meta.url))
const root = resolve(here, '../..')
const out = resolve(process.argv[2] || join(root, 'dist/polish'))
const read = (file) => readFile(resolve(here, file), 'utf8')
const js = (value) => JSON.stringify(value).replaceAll('<', '\\u003c')
const script = (source) => '<script>' + source.replace(/<\/script/gi, '<\\/script') + '</script>'
function inject(text, key, value) {
  if (text.split(key).length !== 2) throw new Error('Check preview hook: ' + key)
  return text.replace(key, () => value)
}
const paint = await read('cloth.js')
const bundle = await build({
  root,
  configFile: false,
  envDir: false,
  publicDir: false,
  logLevel: 'error',
  plugins: [
    {
      name: 'noteflow-local-fixtures',
      enforce: 'pre',
      transform(source, path) {
        // AppProvider only starts production hydration. Keep the store and actual React controls.
        if (path === join(root, 'src/App.tsx')) {
          return inject(
            source,
            'import { AppProvider } from "./store";',
            'const AppProvider = ({children}) => children;',
          )
        }
        if (path === join(root, 'src/components/login/cloth-login.js')) {
          const cloth = inject(source, 'function paintTexture(){', paint + '\nfunction paintTexture(){')
          const weave = inject(
            cloth,
            'const pad=28,content=CW-pad*2;',
            'const pad=28,content=CW-pad*2; if (isRefined()) finishHem();',
          )
          return inject(
            weave,
            "tc.fillStyle=palette['button-ink'];",
            "if (isRefined()) finishButton(pad,card.buttonY,content); tc.fillStyle=palette['button-ink'];",
          )
        }
      },
    },
    react(),
    tailwind(),
  ],
  build: {
    write: false,
    cssCodeSplit: false,
    assetsInlineLimit: 3000000,
    license: true,
    rolldownOptions: { input: join(here, 'scene.jsx'), output: { format: 'iife', codeSplitting: false } },
  },
})
const chunks = bundle.output.filter((item) => item.type === 'chunk')
if (chunks.length !== 1) throw new Error('Expected one offline bundle')
const asset = (ext) => bundle.output.find((item) => item.fileName.endsWith(ext))?.source
const styles = asset('.css')
if (!styles) throw new Error('Missing application styles')
const common = script(await read('compare.js'))
const meta = '<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
const app =
  '<!doctype html><html lang="zh-CN"><head>' +
  meta +
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; img-src blob: data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'none'\">" +
  '<style>' +
  styles +
  '</style><style id="refinement">' +
  (await read('polish.css')) +
  '</style>' +
  '</head><body><div id="root" data-scene-options></div>' +
  common +
  script(chunks[0].code) +
  '</body></html>'
const shell = inject(await read('preview.html'), '__PRODUCT_SOURCE__', js(app))
await mkdir(out, { recursive: true })
await writeFile(join(out, 'index.html'), shell)
for (const [name, hash] of Object.entries({
  login: 'login',
  mobile: 'note/phone',
  assistant: 'chat',
  night: 'note/dark',
  site: 'site',
})) {
  await writeFile(join(out, name + '.html'), meta + script('location.replace("index.html#' + hash + '")'))
}
if (asset('.md')) await writeFile(join(out, 'LICENSES.md'), asset('.md'))
const site = join(out, 'website')
await mkdir(site, { recursive: true })
for (const name of ['assets', 'film.js', 'styles.css'])
  await cp(join(root, 'website', name), join(site, name), { recursive: true })
const original = await read('../../website/index.html')
const website = inject(
  original,
  '</head>',
  '<style id="refinement">' + (await read('site.css')) + '</style>' + common + '</head>',
)
await writeFile(join(site, 'index.html'), website)
console.log(out, Math.ceil(shell.length / 1024) + ' KiB')
