import React, { useState, useRef, useCallback, useEffect, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { River, useWidth } from './kit'
import { initialFolders, initialNotes, preset, labelOf } from './scenes'
import { Site, Gallery, Login } from './entry'
import { Workspace } from './workspace'
import { Writing } from './writing'
import { Panels } from './panels'
import './base.css'
import './entry.css'
import './workspace.css'
import './assistant.css'
import './panels.css'
import './writing.css'

function App() {
  const path = () => location.hash.slice(1) || window.start
  const [u, update] = useState(() => preset(path()))
  const [notes, setNotes] = useState(initialNotes)
  const [folders, setFolders] = useState(initialFolders)
  const [message, notify] = useState('')
  const [memory, setMemory] = useState(true)
  const [memories, changeMemories] = useState([
    ['表达偏好', '先用一句话说清楚结论。遇到抽象概念，举一个日常生活里的例子，再解释原理。'],
    ['写作习惯', '做读书笔记时，把书中的原话和自己的想法分开。引用已有笔记要标明出处。'],
    ['近期关注', '最近在整理山水画与平面设计的关系，尤其关注留白和疏密。'],
  ])
  const [trash, setTrash] = useState([
    { ...initialNotes[2], title: '配色试验 · 第一版', id: 'old1' },
    { ...initialNotes[4], title: '检索笔记初稿', id: 'old2' },
  ])
  const width = useWidth()
  const timer = useRef(),
    extra = useRef(null),
    count = useRef(0)
  const flash = useCallback((msg) => {
    clearTimeout(timer.current)
    notify(msg)
    timer.current = setTimeout(() => notify(''), 2550)
  }, [])
  const set = useCallback((delta) => update((old) => ({ ...old, ...delta })), [])
  const show = useCallback((layer, data = {}) => set({ layer, ...data }), [set])
  const close = useCallback(() => show(null), [show])
  const navigate = useCallback(() => {
    const overrides = extra.current
    extra.current = null
    update((old) => ({ ...preset(path(), old.dark), ...overrides }))
  }, [])
  const go = useCallback(
    (name, opts = {}) => {
      extra.current = opts
      if (location.hash === '#' + name) navigate()
      else location.hash = name
    },
    [navigate],
  )
  useEffect(() => {
    addEventListener('hashchange', navigate)
    const key = (e) => {
      if (e.isComposing) return
      const mod = e.metaKey || e.ctrlKey
      if (
        (mod && e.key === '/') ||
        (e.key === '?' && !e.target.closest('input,textarea,[contenteditable]'))
      ) {
        e.preventDefault()
        go('gallery')
      }
      if (mod && e.key.toLowerCase() === 'k' && u.view === 'work' && !u.layer) {
        e.preventDefault()
        show('search')
      }
      if (e.key === 'Escape' && !u.layer) {
        if (u.drawer) set({ drawer: null })
        else if (u.focus) set({ focus: false, library: true })
      }
    }
    addEventListener('keydown', key)
    return () => {
      removeEventListener('hashchange', navigate)
      removeEventListener('keydown', key)
    }
  }, [u.view, u.layer, u.drawer, u.focus, navigate])
  useLayoutEffect(() => {
    document.documentElement.classList.toggle('dark', u.dark)
    document.title = labelOf(u.scene) + ' · 知流 NoteFlow'
  }, [u.dark, u.scene])
  const note = notes.find((n) => n.id === u.note) || notes[0]
  const change = (diff, id = note?.id) =>
    setNotes((old) => old.map((n) => (n.id === id ? { ...n, ...diff } : n)))
  const open = (n, opts = {}) =>
    set({
      view: 'work',
      note: n.id,
      open: [...new Set([...u.open, n.folder])],
      focus: false,
      empty: false,
      drawer: null,
      layer: null,
      ...opts,
    })
  const newNote = (title, blocks, folder = 'design') => {
    const id = 'new' + ++count.current
    const item = { id, title, blocks, folder, tags: [], fresh: true }
    setNotes((old) => [item, ...old])
    open(item, { library: true, ai: false, editTitle: true })
  }
  const ctx = {
    u,
    set,
    go,
    show,
    close,
    flash,
    width,
    notes,
    setNotes,
    note,
    change,
    open,
    newNote,
    folders,
    setFolders,
    trash,
    setTrash,
    memories,
    changeMemories,
    memory,
    setMemory,
  }
  const Page = {
    gallery: Gallery,
    auth: Login,
    site: Site,
    work: Workspace,
    draft: Writing,
    review: Writing,
  }[u.view]
  return (
    <River.Provider value={ctx}>
      <div data-scene={u.scene} key={u.scene}>
        <Page />
        {u.layer && <Panels key={u.layer} />}
        {message && (
          <div className="toast" role="status">
            {message}
          </div>
        )}
      </div>
    </River.Provider>
  )
}
createRoot(document.querySelector('#root')).render(<App />)
