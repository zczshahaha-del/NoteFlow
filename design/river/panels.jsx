import React, { useState, useLayoutEffect } from 'react'
import {
  Search,
  ArrowUpRight,
  ChevronRight,
  ChevronLeft,
  FileText,
  FilePlus,
  FolderPlus,
  FolderOpen,
  FolderClosed,
  FolderInput,
  X,
  Check,
  Plus,
  Pencil,
  Pin,
  Star,
  Trash2,
  Settings2,
  LogOut,
  FileDown,
  Link2,
  History,
  Paperclip,
  FilePen,
  Upload,
  Download,
  BookOpen,
  ListChecks,
  TableProperties,
  CornerDownLeft,
  Inbox,
  RotateCcw,
  UserRound,
  Paintbrush,
  Brain,
  CircleCheck,
  MessagesSquare,
  Database,
  Mail,
  ArrowUp,
  MessageSquare,
  Hash,
  SearchX,
  FileArchive,
} from 'lucide-react'
import {
  cx,
  Sheet,
  Action,
  Bar,
  Select,
  Option,
  Icon,
  useRiver,
  lake,
  sketch,
  Confirm,
  Spark,
  Choice,
  NavLink,
  Mark,
} from './kit'
import { asText, templates, intro } from './scenes'
import { DraftSheet } from './writing'

export function Panels() {
  const { u, close, go, flash, notes, note, folders, setFolders, trash, setTrash, setNotes, open } =
    useRiver()
  const name = u.layer
  const item = (u.isFolder ? folders : notes).find((n) => n.id === u.selected) || note
  if (['search', 'none'].includes(name)) return <Find />
  if (['account', 'more'].includes(name)) return <Menu item={item} account={name === 'account'} />
  if (['create', 'folder', 'move', 'rename'].includes(name)) return <LibraryEdit item={item} />
  if (name === 'remove')
    return (
      <Confirm
        title={'删除「' + (item.title || item.name) + '」？'}
        back={close}
        action={u.isFolder ? '删除文件夹' : '移至回收站'}
        destructive
        detail={u.isFolder ? '文件夹内的示例笔记也会被删除。' : '这篇笔记会移至回收站，可以随时恢复。'}
        submit={() => {
          const remaining = notes.filter((n) => (u.isFolder ? n.folder !== item.id : n.id !== item.id))
          if (u.isFolder) setFolders(folders.filter((f) => f.id !== item.id))
          else setTrash([...trash, item])
          setNotes(remaining)
          if (remaining[0] && !remaining.includes(note)) open(remaining[0], { ai: false })
          else close()
          flash(u.isFolder ? '已删除示例文件夹' : '已移至回收站')
        }}
      />
    )
  if (['files', 'outline', 'links', 'tags', 'versions', 'conflict', 'quick', 'image'].includes(name))
    return <DocumentTools />
  if (['profile', 'appearance', 'mind', 'data', 'trash', 'memory', 'email'].includes(name))
    return <Settings />
  if (['history', 'trace'].includes(name)) return <Conversations />
  if (['organize', 'save'].includes(name)) return <DraftSheet />
  if (name === 'exit')
    return (
      <Confirm
        title="退出登录？"
        detail="演示结束后会回到登录页。"
        back={close}
        submit={() => go('login')}
        action="退出登录"
      />
    )
  return null
}
function Menu({ item, account }) {
  const { u, show, close, width, change, setFolders, folders, go, flash, trash } = useRiver()
  const folder = u.isFolder
  useLayoutEffect(() => {
    const el = document.querySelector('dialog.pop')
    if (width <= 700 || !el) return
    const rect = u.anchor
    const x = account ? (rect?.right || 138) + 6 : (rect?.right || innerWidth / 2) - 22
    const y = account ? (rect?.bottom || innerHeight - 24) - el.offsetHeight : (rect?.bottom || 150) + 5
    el.style.left = Math.max(10, Math.min(x, innerWidth - el.offsetWidth - 14)) + 'px'
    el.style.top = Math.max(10, Math.min(y, innerHeight - el.offsetHeight - 12)) + 'px'
  }, [width])
  const edit = (info) => {
    if (folder)
      setFolders(
        folders
          .map((f) => (f.id === item.id ? { ...f, ...info } : f))
          .sort((a, b) => Number(!!b.pin) - Number(!!a.pin)),
      )
    else change(info, item.id)
    close()
  }
  const openLayer = (layer) => show(layer)
  const option = (I, name, layer, action) => (
    <Option icon={I} onClick={action || (() => openLayer(layer))}>
      {name}
    </Option>
  )
  return (
    <Sheet label={account ? '账号操作' : '更多操作'} className="pop" close={close}>
      {account ? (
        <>
          <div className="menu-name">
            <img src={lake} className="avatar" alt="" />
            林川
          </div>
          <hr />
          {option(Settings2, '设置', 'profile')}
          <Option icon={Trash2} onClick={() => show('trash')}>
            回收站 <small className="end">{trash.length || ''}</small>
          </Option>
          <hr />
          {option(LogOut, '退出登录', 'exit')}
        </>
      ) : (
        <>
          {folder && option(FilePlus, '新建笔记', 'create', () => show('create', { target: item.id }))}
          {!folder && option(Star, item.star ? '取消收藏' : '收藏', null, () => edit({ star: !item.star }))}
          {option(Pin, item.pin ? '取消置顶' : '置顶', null, () => edit({ pin: !item.pin }))}
          {option(Pencil, '重命名', 'rename')}
          {!folder && option(FolderInput, '移动到', 'move')}
          {!folder && item.id === u.note && (
            <>
              <hr />
              {option(FilePen, 'AI 修改预览', null, () => go('compare', { note: item.id }))}
              {option(Paperclip, '附件', 'files')}
              {option(Link2, '关联笔记', 'links')}
              {option(History, '版本历史', 'versions')}
            </>
          )}
          {!folder &&
            option(FileDown, '导出 Markdown', null, () => {
              close()
              flash('仅演示导出入口，不写入文件')
            })}
          <hr />
          <Option className="danger" icon={Trash2} onClick={() => show('remove')}>
            删除
          </Option>
        </>
      )}
    </Sheet>
  )
}
function Hit({ text, q }) {
  const i = text.toLowerCase().indexOf(q.toLowerCase())
  if (!q || i === -1) return text
  return (
    <>
      {text.slice(0, i)}
      <mark>{text.slice(i, i + q.length)}</mark>
      {text.slice(i + q.length)}
    </>
  )
}
function Find() {
  const { u, notes, open, close, folders } = useRiver()
  const [query, type] = useState(u.layer === 'none' ? '白鹭' : u.scene === 'search' ? '山水' : '')
  const [pos, select] = useState(0)
  const [scope, filter] = useState('all')
  const q = query.trim()
  const results = notes.filter((n) =>
    (scope === 'all' ? asText(n) : n.title).toLowerCase().includes(q.toLowerCase()),
  )
  const visit = (n) => {
    if (!n) return
    open(n, { ai: false })
    const index = n.blocks.findIndex(([_, text]) => String(text).includes(q))
    if (index >= 0 && q) scrollToParagraph(index)
    else document.querySelector('.paper')?.scrollTo(0, 0)
  }
  return (
    <Sheet label="搜索笔记" className="search" close={close} initial="input">
      <div className="row search-bar">
        <Search size={22} />
        <input
          className="grow"
          aria-label="搜索笔记"
          value={query}
          placeholder="搜索笔记、章节或正文"
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter') {
              e.preventDefault()
              visit(results[pos])
            }
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault()
              const next = (pos + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % (results.length || 1)
              select(next)
              document.querySelector('#hit' + next)?.scrollIntoView({ block: 'nearest' })
            }
          }}
          onChange={(e) => {
            type(e.target.value)
            select(0)
          }}
        />
        {query && (
          <Icon
            icon={X}
            label="清空搜索"
            size={16}
            onClick={() => {
              type('')
              select(0)
              document.querySelector('.search input').focus()
            }}
          />
        )}
        <button className="flat" onClick={close}>
          取消
        </button>
      </div>
      <div className="search-scope row">
        <button
          aria-pressed={scope === 'all'}
          onClick={() => {
            filter('all')
            select(0)
          }}
        >
          全部
        </button>
        <button
          aria-pressed={scope === 'title'}
          onClick={() => {
            filter('title')
            select(0)
          }}
        >
          仅标题
        </button>
        <small className="end">{q ? results.length + ' 篇笔记' : '最近打开'}</small>
      </div>
      <div className="hits">
        {results.map((n, i) => {
          const brief = String(
            n.blocks.find((b) => b[0] !== 'table' && b[1].includes(q))?.[1] || n.blocks[0]?.[1] || '',
          )
          return (
            <button
              id={'hit' + i}
              key={n.id}
              className={cx('hit', i === pos && 'current')}
              onMouseEnter={() => select(i)}
              onClick={() => visit(n)}
            >
              <FileText size={19} />
              <div className="grow">
                <strong>
                  <Hit text={n.title} q={q} />
                </strong>
                <small>{folders.find((f) => f.id === n.folder)?.name}</small>
                <p className="ellipsis">
                  <Hit text={brief.slice(Math.max(0, brief.indexOf(q) - 12))} q={q} />
                </p>
              </div>
              {i === pos && <CornerDownLeft size={16} />}
            </button>
          )
        })}
        {!results.length && (
          <div className="zero">
            <SearchX size={33} />
            <h3>没有找到匹配的笔记</h3>
            <button
              className="link"
              onClick={() => {
                type('')
                filter('all')
              }}
            >
              清空关键词
            </button>
          </div>
        )}
      </div>
      <div className="search-foot">
        <kbd>↑ ↓</kbd> 选择 <kbd>↵</kbd> 打开 <kbd>esc</kbd> 关闭
      </div>
    </Sheet>
  )
}
function LibraryEdit({ item }) {
  const { u, close, show, newNote, folders, setFolders, change, set, flash } = useRiver()
  const rename = u.layer === 'rename',
    move = u.layer === 'move'
  const [title, type] = useState(rename ? item.name || item.title : '')
  const [target, pick] = useState(
    move
      ? folders.find((f) => f.id !== item.folder)?.id
      : folders.find((f) => f.id === u.target)?.id || folders[0]?.id,
  )
  const options = folders.map((f) => [f.id, f.name])
  if (u.layer === 'create')
    return (
      <Sheet label="新建笔记" close={close} className="create">
        <Bar title="新建笔记" close={close} />
        <div className="fields">
          <div className="templates">
            {templates.map(([name, sections], i) => {
              const I = [FilePlus, MessagesSquare, TableProperties, BookOpen, ListChecks][i]
              return (
                <button
                  key={name}
                  onClick={() =>
                    newNote(
                      i ? name : '未命名笔记',
                      i
                        ? sections.flatMap((s) => [
                            ['h', s],
                            ['p', ''],
                          ])
                        : [['p', '']],
                      target,
                    )
                  }
                >
                  <I size={24} />
                  {name}
                </button>
              )
            })}
            <button onClick={() => show('folder')}>
              <FolderPlus size={24} />
              新建文件夹
            </button>
          </div>
          <Select label="保存位置" list={options} value={target} onChange={pick} />
        </div>
      </Sheet>
    )
  const submit = () => {
    if (!move && !title.trim()) return
    if (rename) {
      if (u.isFolder) setFolders(folders.map((f) => (f.id === item.id ? { ...f, name: title.trim() } : f)))
      else change({ title: title.trim() }, item.id)
      close()
    } else if (move) {
      change({ folder: target }, item.id)
      set({ layer: null, open: [...new Set([...u.open, target])] })
    } else {
      const next = { id: 'folder-' + Date.now(), name: title.trim() }
      setFolders([next, ...folders])
      set({ layer: null, open: [next.id, ...u.open] })
    }
    flash(move ? '笔记已移动' : rename ? '名称已更新' : '已新建示例文件夹')
  }
  const heading = move ? '移动笔记' : rename ? '重命名' : '新建文件夹'
  return (
    <Sheet label={heading} close={close} className="small" initial="input">
      <Bar title={heading} close={close} />
      <div className="fields">
        {move ? (
          <>
            <p className="row">
              <FileText size={16} />
              {item.title}
            </p>
            <label>移到</label>
            <div className="locations">
              {options.map(([id, name]) => (
                <Choice active={target === id} key={id} onClick={() => pick(id)}>
                  <FolderClosed size={16} />
                  {name}
                  {id === item.folder && <small>当前位置</small>}
                </Choice>
              ))}
            </div>
          </>
        ) : (
          <>
            <label htmlFor="filename">名称</label>
            <input
              id="filename"
              value={title}
              className="input"
              placeholder={rename ? '输入新名称' : '输入文件夹名称'}
              onChange={(e) => type(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && submit()}
            />
            {!rename && (
              <p className="folder-path">
                <FolderOpen size={15} />
                知识库
              </p>
            )}
          </>
        )}
      </div>
      <div className="sheetfoot">
        <Action onClick={close}>取消</Action>
        <Action primary disabled={move ? target === item.folder || !target : !title.trim()} onClick={submit}>
          {move ? '移动到这里' : rename ? '保存' : '创建'}
        </Action>
      </div>
    </Sheet>
  )
}
function scrollToParagraph(i) {
  requestAnimationFrame(() => {
    const el = document.getElementById('para' + i)
    el?.scrollIntoView({ block: 'center' })
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches)
      el?.animate([{ background: 'var(--mark)' }, { background: 'transparent' }], { duration: 1800 })
  })
}
function DocumentTools() {
  const { u, close, note, change, open, notes, flash } = useRiver()
  const layer = u.layer
  const [input, type] = useState('')
  const [version, pick] = useState('1')
  const [confirm, ask] = useState(false)
  const [changed, revise] = useState(false)
  const [files, update] = useState(
    note.files ||
      (note.id === 'space'
        ? [
            ['江上行舟.webp', '插图 · 69 KB'],
            ['看画手记.pdf', 'PDF · 218 KB'],
          ]
        : []),
  )
  const replace = (text, index = note.blocks.findIndex((b) => b[0] === 'p')) => {
    change({ blocks: note.blocks.map((b, i) => (i === index ? [b[0], text] : b)) })
    close()
    flash('示例笔记已更新')
  }
  const saveFiles = (arr) => {
    update(arr)
    change({ files: arr })
  }
  const addTag = () => {
    const tag = input.trim().replace(/^#/, '')
    if (tag && !note.tags.includes(tag)) change({ tags: [...note.tags, tag] })
    type('')
  }
  const first = note.blocks.find((b) => b[0] === 'p')?.[1] ?? intro
  const old =
    note.id !== 'space'
      ? '最初的想法。' + first
      : [
          '江上很静，水面铺得很开，只有一艘小船从画里穿过。',
          '看一幅山水画。先看到小船，再看到江水。',
          '留白的作用，可以从一条船讲起。',
        ][Number(version)]
  const suggestion = changed
    ? '先看到船，再看到江。水没有边界。'
    : u.selection === '我先看见了船，然后才看见水。'
      ? '映入眼帘的是一叶小舟，随后才是整片江水。'
      : '换个角度看，画里的空白也在引导视线。'
  if (layer === 'image')
    return (
      <Sheet label="江上行舟" className="lightbox" close={close}>
        <button onClick={close} aria-label="关闭大图">
          <img src={sketch} alt="江上行舟" />
        </button>
      </Sheet>
    )
  if (confirm)
    return (
      <Confirm
        title="恢复这个版本？"
        action="恢复"
        detail="这次演示只替换示例首段，刷新可还原。"
        submit={() => replace(old)}
        back={() => ask(false)}
      />
    )
  const content = {
    outline: [
      '本文目录',
      <div className="toc">
        {note.blocks.map(
          (b, i) =>
            b[0] === 'h' && (
              <button
                key={i}
                onClick={() => {
                  close()
                  scrollToParagraph(i)
                }}
              >
                {b[1]}
              </button>
            ),
        )}
        {!note.blocks.some((b) => b[0] === 'h') && <p>添加小标题后，会在这里生成目录。</p>}
      </div>,
    ],
    tags: [
      '笔记标签',
      <>
        <div className="taglist">
          {note.tags.map((t) => (
            <button key={t} onClick={() => change({ tags: note.tags.filter((v) => v !== t) })}>
              #{t}
              <X size={14} />
            </button>
          ))}
        </div>
        <div className="linefield">
          <Hash size={16} />
          <input
            value={input}
            aria-label="输入标签"
            placeholder="输入标签"
            maxLength={24}
            onChange={(e) => type(e.target.value)}
            onKeyDown={(e) => {
              if (!e.nativeEvent.isComposing && e.key === 'Enter') {
                e.preventDefault()
                addTag()
              }
            }}
          />
          <button className="link" onClick={addTag}>
            添加
          </button>
        </div>
      </>,
    ],
    files: [
      '附件',
      <>
        <button
          className="drop"
          onClick={() => saveFiles([...files, ['示例附件 ' + (files.length + 1) + '.pdf', 'PDF · 128 KB']])}
        >
          <Upload size={21} />
          添加示例附件<small>单个文件不超过 10 MB</small>
        </button>
        {files.map(([name, info], i) => (
          <div className="item row" key={i}>
            {name.includes('webp') ? <img src={sketch} alt="" /> : <FileText size={20} />}
            <div className="grow">
              <h3>{name}</h3>
              <small>{info}</small>
            </div>
            <Icon
              label="插入笔记"
              icon={CornerDownLeft}
              onClick={() => {
                change({ blocks: [...note.blocks, name.includes('webp') ? ['image', name] : ['p', name]] })
                close()
                scrollToParagraph(note.blocks.length)
              }}
            />
            <Icon label="移除附件" icon={Trash2} onClick={() => saveFiles(files.filter((_, j) => j !== i))} />
          </div>
        ))}
      </>,
    ],
    links: [
      '关联笔记',
      <>
        {['链接到', '反向链接', '智能相关'].map((label, i) => {
          const n = notes.filter((a) => a.id !== note.id)[[0, 6, 1][i]]
          return (
            <section key={label} className="rel">
              <small>{label}</small>
              {n ? (
                <Option icon={FileText} onClick={() => open(n, { ai: false })}>
                  {n.title}
                  <ArrowUpRight size={16} className="end" />
                </Option>
              ) : (
                <p>暂无关联</p>
              )}
            </section>
          )
        })}
      </>,
    ],
    versions: [
      '版本历史',
      <>
        <div className="timeline">
          {['今天　14:28', '昨天　20:16', '12 月 11 日　09:40'].map((time, i) => (
            <button key={i} aria-pressed={Number(version) === i} onClick={() => pick(String(i))}>
              <span />
              {time}
              <small className="end">{['自动保存', 'AI 修改', '手动编辑'][i]}</small>
            </button>
          ))}
        </div>
        <div className="delta">
          <small>历史首段</small>
          <p>{old}</p>
          <small>当前首段</small>
          <p>{first}</p>
        </div>
        <Action primary icon={RotateCcw} onClick={() => ask(true)}>
          恢复此版本
        </Action>
      </>,
    ],
    conflict: [
      '这篇笔记已在另一处更新',
      <>
        <p>你的修改已保留为副本。</p>
        <div className="delta">
          <small>另一处保存的版本</small>
          <p>{old}</p>
          <small>我的副本</small>
          <p>{first}</p>
        </div>
        <div className="row">
          <Action onClick={close}>稍后处理</Action>
          <Action
            primary
            onClick={() => {
              close()
              flash('已打开示例副本')
            }}
          >
            打开我的副本
          </Action>
        </div>
      </>,
    ],
    quick: [
      'AI 改一下',
      <>
        <div className="quote">{u.selection}</div>
        <p className="suggest">
          <Spark size={18} />
          {suggestion}
        </p>
        <div className="linefield">
          <input
            aria-label="改写要求"
            value={input}
            onChange={(e) => type(e.target.value)}
            placeholder="试试「更简洁」"
            onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && revise(true)}
          />
          <Icon icon={ArrowUp} label="按要求修改" onClick={() => revise(true)} />
        </div>
      </>,
    ],
  }
  const [title, body] = content[layer]
  return (
    <Sheet
      label={title}
      className={cx('doc-tool', layer === 'tags' && 'small', layer === 'outline' && 'outline')}
      close={close}
      side={['files', 'versions', 'links'].includes(layer)}
    >
      <Bar title={title} close={close} />
      <div className="fields">{body}</div>
      {layer === 'quick' && (
        <div className="sheetfoot">
          <button className="flat" onClick={() => revise(!changed)}>
            <RotateCcw size={15} />
            换个说法
          </button>
          <Action onClick={close} className="end">
            取消
          </Action>
          <Action
            primary
            onClick={() => {
              const idx = u.selectionIndex || 0
              const text = note.blocks[idx]?.[1]
              if (typeof text === 'string' && text.includes(u.selection))
                replace(text.replace(u.selection, suggestion), idx)
              else {
                close()
                flash('请在同一段内选择文字')
              }
            }}
          >
            替换选区
          </Action>
        </div>
      )}
    </Sheet>
  )
}

const settingsNav = [
  ['profile', UserRound, '账号与安全'],
  ['appearance', Paintbrush, '外观'],
  ['mind', Brain, 'AI 与记忆'],
  ['data', Database, '数据管理'],
  ['trash', Trash2, '回收站'],
]
function Settings() {
  const {
    u,
    close,
    show,
    set,
    width,
    trash,
    setTrash,
    notes,
    setNotes,
    memory,
    setMemory,
    memories,
    changeMemories,
  } = useRiver()
  const page = u.layer
  const [mobileNav, toggle] = useState(false)
  const [query, type] = useState('')
  const [current, edit] = useState(null)
  const [confirm, ask] = useState(false)
  const [draft, write] = useState('')
  const [sent, send] = useState(false)
  const [status, info] = useState('')
  const parent = page === 'memory' ? 'mind' : page === 'email' ? 'profile' : page
  const title =
    page === 'memory' ? '记忆摘要' : page === 'email' ? '更换邮箱' : settingsNav.find((i) => i[0] === page)[2]
  const nested = parent !== page
  const back = () => (nested ? show(parent) : toggle(true))
  const nav = width > 700 || mobileNav
  const body = width > 700 || !mobileNav
  const line = (heading, description, action) => (
    <div className="setting-line">
      <div className="grow">
        <h3>{heading}</h3>
        {description && <p>{description}</p>}
      </div>
      {action}
    </div>
  )
  const editMemory = () => {
    changeMemories(memories.map((m, i) => (i === current ? [m[0], draft.trim()] : m)))
    edit(null)
  }
  if (confirm)
    return (
      <Confirm
        title="删除这段记忆？"
        detail="该条示例记忆将被移除。原对话和笔记会保留。"
        action="删除"
        destructive
        submit={() => {
          changeMemories(memories.filter((_, i) => i !== current))
          ask(false)
          edit(null)
        }}
        back={() => ask(false)}
      />
    )
  return (
    <Sheet label="设置" className="prefs" close={close}>
      {nav && (
        <div className="prefs-nav">
          <Bar title="设置" close={close} />
          {settingsNav.map(([id, I, label]) => (
            <Option
              icon={I}
              key={id}
              aria-pressed={parent === id}
              onClick={() => {
                toggle(false)
                show(id)
              }}
            >
              {label}
              {id === 'trash' && !!trash.length && <small className="end">{trash.length}</small>}
            </Option>
          ))}
        </div>
      )}
      {body && (
        <div className="prefs-page">
          <div className="sheetbar">
            {(nested || width <= 700) && <Icon icon={ChevronLeft} label="返回设置" onClick={back} />}
            <h2>{title}</h2>
            <Icon icon={X} label="关闭" onClick={close} />
          </div>
          <section className="prefs-body">
            {page === 'profile' && (
              <>
                <div className="profile row">
                  <img className="avatar" src={lake} alt="" />
                  <strong>林川</strong>
                </div>
                {line(
                  '登录邮箱',
                  u.email || 'lin@example.com',
                  <Action onClick={() => show('email')}>更换邮箱</Action>,
                )}
                {line(
                  '当前账号',
                  null,
                  <button className="link danger" onClick={() => show('exit')}>
                    退出登录
                  </button>,
                )}
              </>
            )}
            {page === 'email' && (
              <div className="fields">
                <label htmlFor="new-email">新邮箱</label>
                <div className="linefield">
                  <Mail size={16} />
                  <input id="new-email" readOnly value="chuan@example.com" />
                </div>
                {sent && (
                  <>
                    <label htmlFor="new-code">邮箱验证码</label>
                    <input className="input" readOnly value="482516" id="new-code" />
                  </>
                )}
                <p>仅使用示例数据，不会发送邮件。</p>
                <Action
                  primary
                  onClick={() => (sent ? set({ layer: 'profile', email: 'chuan@example.com' }) : send(true))}
                >
                  {sent ? '确认更换' : '获取验证码'}
                </Action>
              </div>
            )}
            {page === 'appearance' && (
              <>
                <h3>显示模式</h3>
                <div className="swatches">
                  {['浅色', '深色'].map((name, i) => (
                    <button
                      key={name}
                      aria-pressed={u.dark === Boolean(i)}
                      onClick={() => set({ dark: !!i })}
                    >
                      <div aria-hidden="true" className={'sample sample' + i}>
                        <div>
                          <Mark size={16} />
                          <i />
                          <i />
                          <i />
                        </div>
                        <div>
                          <strong>山水画里的留白</strong>
                          <i />
                          <i />
                          <i />
                        </div>
                      </div>
                      <span>
                        {name}
                        {u.dark === !!i && <CircleCheck size={16} />}
                      </span>
                    </button>
                  ))}
                </div>
              </>
            )}
            {page === 'mind' && (
              <>
                {line(
                  '长期记忆',
                  '允许知流在后续对话中参考记住的内容。',
                  <button
                    className="switch"
                    role="switch"
                    aria-label="长期记忆"
                    aria-checked={memory}
                    onClick={() => setMemory(!memory)}
                  >
                    <span />
                  </button>,
                )}
                {line(
                  '记忆摘要',
                  '查看、修改或删除 AI 记住的内容。',
                  <Action onClick={() => show('memory')}>
                    查看
                    <ChevronRight size={14} />
                  </Action>,
                )}
              </>
            )}
            {page === 'memory' && (
              <>
                <div className="linefield">
                  <Search size={17} />
                  <input
                    placeholder="搜索记忆"
                    aria-label="搜索记忆"
                    value={query}
                    onChange={(e) => type(e.target.value)}
                  />
                </div>
                {memories.map(
                  ([name, text], i) =>
                    [name, text].join('').includes(query) && (
                      <div key={name} className="memory-piece">
                        <div className="row">
                          <h3 className="grow">{name}</h3>
                          <Icon
                            icon={Pencil}
                            size={15}
                            label={'编辑' + name}
                            onClick={() => {
                              edit(i)
                              write(text)
                            }}
                          />
                        </div>
                        {current === i ? (
                          <>
                            <textarea
                              rows="4"
                              className="input"
                              aria-label="记忆内容"
                              value={draft}
                              onChange={(e) => write(e.target.value)}
                            />
                            <div className="row">
                              <button className="link danger" onClick={() => ask(true)}>
                                删除这段
                              </button>
                              <Action className="end" onClick={() => edit(null)}>
                                取消
                              </Action>
                              <Action primary disabled={!draft.trim()} onClick={editMemory}>
                                保存
                              </Action>
                            </div>
                          </>
                        ) : (
                          <p>{text}</p>
                        )}
                      </div>
                    ),
                )}
                {!memories.some((m) => m.join('').includes(query)) && (
                  <div className="zero">没有找到记忆</div>
                )}
              </>
            )}
            {page === 'data' && (
              <>
                {line(
                  '导入笔记',
                  '支持 Markdown、ZIP 和知流备份。',
                  <Action
                    icon={Upload}
                    onClick={() => info('已选择示例文件「阅读笔记.md」，演示中不会读取本机文件。')}
                  >
                    导入
                  </Action>,
                )}
                {line(
                  '导出 Markdown',
                  '将笔记正文带到其他软件。',
                  <Action icon={Download} onClick={() => info('导出预览 · 笔记正文.zip，不会写入磁盘。')}>
                    导出
                  </Action>,
                )}
                {line(
                  '备份知识库',
                  '包含笔记、目录、版本和附件。聊天与长期记忆单独保存。',
                  <Action
                    icon={FileArchive}
                    onClick={() => info('备份预览 · 知识库备份.zip，不会写入磁盘。')}
                  >
                    备份
                  </Action>,
                )}
                {status && (
                  <div className="notice" role="status">
                    {status}
                  </div>
                )}
                <Option icon={Trash2} onClick={() => show('trash')}>
                  回收站
                  <ChevronRight size={15} className="end" />
                </Option>
              </>
            )}
            {page === 'trash' &&
              (trash.length ? (
                trash.map((n) => (
                  <div className="item row" key={n.id}>
                    <FileText size={18} />
                    <div className="grow">
                      <h3>{n.title}</h3>
                      <small>今天移入</small>
                    </div>
                    <Action
                      onClick={() => {
                        setTrash(trash.filter((t) => n.id !== t.id))
                        setNotes([...notes, n])
                        info('已恢复「' + n.title + '」')
                      }}
                    >
                      恢复
                    </Action>
                  </div>
                ))
              ) : (
                <div className="zero">
                  <Inbox size={30} />
                  回收站是空的
                </div>
              ))}
            {page === 'trash' && status && (
              <div className="notice" role="status">
                {status}
              </div>
            )}
          </section>
        </div>
      )}
    </Sheet>
  )
}

const tasks = ['为什么我会先看到小船？', '排版和绘画有什么相似之处？', '山水画入门课', '给开头换个写法']
function Conversations() {
  const { u, set, close, go } = useRiver()
  const trace = u.layer === 'trace'
  const [q, query] = useState('')
  const [items, update] = useState(u.sessions || tasks)
  const [current, pick] = useState(-1)
  const [editing, edit] = useState(-1)
  const [text, type] = useState('')
  const save = (next) => {
    update(next)
    set({ sessions: next })
  }
  const title = trace ? '任务进度' : '历史对话'
  if (current !== -1)
    return (
      <Confirm
        title="删除这段对话？"
        detail={items[current] + '　已保存的笔记会保留。'}
        back={() => pick(-1)}
        action="删除"
        destructive
        submit={() => {
          save(items.filter((_, i) => i !== current))
          pick(-1)
        }}
      />
    )
  return (
    <Sheet label={title} close={close} side className="conv">
      <Bar title={title} close={close} />
      <div className="fields">
        {!trace ? (
          <>
            <div className="linefield">
              <Search size={16} />
              <input
                placeholder="搜索历史对话"
                aria-label="搜索历史对话"
                value={q}
                onChange={(e) => query(e.target.value)}
              />
            </div>
            <Option className="new-chat" icon={Plus} onClick={() => set({ layer: null, chat: 'welcome' })}>
              新建对话
            </Option>
            {items.map(
              (s, i) =>
                s.includes(q) && (
                  <div key={i} className="chat-row row">
                    {editing === i ? (
                      <>
                        <input
                          className="input grow"
                          value={text}
                          onChange={(e) => type(e.target.value)}
                          aria-label="对话名称"
                        />
                        <Icon
                          label="保存名称"
                          icon={Check}
                          onClick={() => {
                            if (text.trim()) {
                              save(items.map((t, j) => (i === j ? text : t)))
                              edit(-1)
                            }
                          }}
                        />
                      </>
                    ) : (
                      <>
                        <button
                          className="grow"
                          onClick={() => {
                            if (s === tasks[3]) go('compare')
                            else set({ chat: s === tasks[2] ? 'brief' : 'chat', layer: null })
                          }}
                        >
                          <MessageSquare size={16} />
                          <span className="ellipsis">{s}</span>
                        </button>
                        <Icon
                          icon={Pencil}
                          size={15}
                          label="重命名"
                          onClick={() => {
                            edit(i)
                            type(s)
                          }}
                        />
                        <Icon icon={Trash2} size={15} label="删除对话" onClick={() => pick(i)} />
                      </>
                    )}
                  </div>
                ),
            )}
            {!items.some((s) => s.includes(q)) && <div className="zero">没有找到对话</div>}
          </>
        ) : (
          <>
            <h3>{tasks[0]}</h3>
            <div className="steps">
              {['已确定回答范围', '已读取当前笔记', '已检索知识库', '回答已生成'].map((s, i) => (
                <div key={s}>
                  <CircleCheck size={17} />
                  <div>
                    <strong>{s}</strong>
                    <p>
                      {
                        [
                          '当前笔记与关联内容',
                          '山水画里的留白',
                          '引用 1 篇笔记中的 1 处原文',
                          '可以在对话中查看',
                        ][i]
                      }
                    </p>
                  </div>
                </div>
              ))}
            </div>
            <NavLink onClick={close}>回到对话</NavLink>
          </>
        )}
      </div>
    </Sheet>
  )
}
