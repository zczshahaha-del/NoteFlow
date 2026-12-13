import React, { useEffect, useRef, useState, useLayoutEffect } from 'react'
import {
  Search,
  PanelLeft,
  PanelLeftClose,
  SquarePen,
  ChevronDown,
  ChevronRight,
  ChevronsUpDown,
  Star,
  FolderClosed,
  FolderOpen,
  FileText,
  Plus,
  Ellipsis,
  CloudCheck,
  Maximize2,
  Minimize2,
  Menu,
  Paperclip,
  Link2,
  History,
  ArrowUpRight,
  Hash,
  CalendarDays,
  Copy,
  Bold,
  Italic,
  Underline,
  Highlighter,
  MessageSquarePlus,
  Pin,
  Upload,
  AlignLeft,
  Strikethrough,
  Quote,
  List,
  Heading2,
} from 'lucide-react'
import { cx, Icon, Brand, Theme, Tour, Action, useRiver, Spark, sketch, lake, Sheet } from './kit'
import { Assistant } from './assistant'

function TreeNode({ item, folder = false, favorite = false }) {
  const { u, set, show, note, open, notes } = useRiver()
  const expanded = folder && u.open.includes(item.id)
  const active = !folder && note?.id === item.id && !favorite
  const Symbol = folder ? (expanded ? FolderOpen : FolderClosed) : favorite ? Star : FileText
  const toggle = () => set({ open: expanded ? u.open.filter((id) => id !== item.id) : [...u.open, item.id] })
  return (
    <>
      <div className={cx('node', folder && 'folder', active && 'active', favorite && 'fav')}>
        <button
          className="grow"
          aria-current={active || undefined}
          aria-expanded={folder ? expanded : undefined}
          onClick={() =>
            folder ? toggle() : open(item, { ai: false, chat: item.id === 'space' ? 'chat' : 'welcome' })
          }
          title={item.title || item.name}
        >
          {folder && (expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />)}
          <Symbol size={folder ? 17 : 16} />
          <span>{item.title || item.name}</span>
          {item.pin && <Pin size={13} />}
        </button>
        <Icon
          icon={Ellipsis}
          className="node-more"
          label={(item.title || item.name) + '的操作'}
          onClick={(e) =>
            show('more', {
              selected: item.id,
              isFolder: folder,
              anchor: e.currentTarget.getBoundingClientRect(),
            })
          }
        />
      </div>
      {expanded && (
        <div className="branch">
          {notes
            .filter((n) => n.folder === item.id)
            .sort((a, b) => Number(!!b.pin) - Number(!!a.pin))
            .map((n) => (
              <TreeNode item={n} key={n.id} />
            ))}
          {!notes.some((n) => n.folder === item.id) && (
            <button className="flat" onClick={() => show('create', { target: item.id })}>
              <Plus size={15} />
              添加笔记
            </button>
          )}
        </div>
      )}
    </>
  )
}
function Library() {
  const { u, notes, folders, set, show, width } = useRiver()
  const favorites = notes.filter((n) => n.star)
  return (
    <aside className="library">
      <div className="lib-head row">
        <Brand small />
        <Icon
          className="end"
          icon={PanelLeftClose}
          label="收起知识库"
          onClick={() => (width < 980 ? set({ drawer: null }) : set({ library: false }))}
        />
      </div>
      <div className="lib-tools row">
        <button className="find grow" onClick={() => show('search')}>
          <Search size={16} />
          搜索笔记<kbd className="end">⌘ K</kbd>
        </button>
        <Icon
          icon={SquarePen}
          label="新建笔记"
          className="compose"
          onClick={() => show('create', { target: 'design' })}
        />
      </div>
      <div className="tree">
        {!!favorites.length && (
          <>
            <h3>收藏</h3>
            {favorites.map((n) => (
              <TreeNode item={n} key={n.id} favorite />
            ))}
          </>
        )}
        <h3>
          知识库
          <Icon label="新建" icon={Plus} size={17} onClick={() => show('create', { target: 'design' })} />
        </h3>
        {folders.map((f) => (
          <TreeNode folder item={f} key={f.id} />
        ))}
      </div>
      <div className="lib-foot row">
        <button
          className="person grow"
          onClick={(e) => show('account', { anchor: e.currentTarget.getBoundingClientRect() })}
        >
          <img className="avatar" src={lake} alt="" />
          林川
          <ChevronsUpDown size={15} />
        </button>
        <Theme />
        <Tour short />
      </div>
    </aside>
  )
}
function Empty() {
  const { go, show } = useRiver()
  return (
    <div className="empty">
      <div className="row">
        <Brand />
        <span className="end" />
        <Tour />
      </div>
      <div className="rise">
        <img src={sketch} alt="" />
        <h1>写下第一篇笔记</h1>
        <p>从一句想法开始，或把已有的笔记带进来。</p>
        <div className="row">
          <Action primary icon={Plus} onClick={() => show('create')}>
            新建笔记
          </Action>
          <Action icon={Upload} onClick={() => show('data')}>
            导入笔记
          </Action>
        </div>
        <button className="link" onClick={() => go('desk')}>
          浏览示例知识库
          <ArrowUpRight size={15} />
        </button>
      </div>
    </div>
  )
}
function Top() {
  const { u, note, change, folders, set, show, width } = useRiver()
  const toggleFocus = () =>
    set(u.focus ? { focus: false, library: true } : { focus: true, ai: false, library: false })
  const menu = (e) =>
    show('more', { selected: note.id, isFolder: false, anchor: e.currentTarget.getBoundingClientRect() })
  return (
    <header className="workspace-head row">
      {(!u.library || (width < 1170 && u.ai)) && !u.focus && width >= 980 && (
        <Icon
          icon={PanelLeft}
          label="展开知识库"
          onClick={() => set({ library: true, ai: width < 1170 ? false : u.ai })}
        />
      )}
      {width < 980 && <Icon icon={Menu} label="展开知识库" onClick={() => set({ drawer: 'library' })} />}
      <div className="crumb grow">
        {width > 655 && (
          <>
            <FolderClosed size={15} />
            <span>{folders.find((f) => f.id === note.folder)?.name}</span>
            <ChevronRight size={13} />
          </>
        )}
        <span>{note.title}</span>
      </div>
      {width > 890 && (
        <span className="synced" title="已保存到本次预览">
          <CloudCheck size={16} />
          已保存
        </span>
      )}
      {width > 595 && (
        <Icon
          icon={Star}
          className={note.star ? 'starred' : ''}
          label={note.star ? '取消收藏' : '收藏笔记'}
          onClick={() => change({ star: !note.star })}
        />
      )}
      <Icon icon={AlignLeft} label="本文目录" onClick={() => show('outline')} />
      {(width > 595 || u.focus) && (
        <Icon
          icon={u.focus ? Minimize2 : Maximize2}
          label={u.focus ? '退出专注' : '专注阅读'}
          onClick={toggleFocus}
        />
      )}
      <Icon icon={Ellipsis} label="笔记操作" onClick={menu} />
      {(!u.ai || width < 980) && !u.focus && (
        <button
          className="flat open-ai"
          aria-label="打开知流 AI"
          onClick={() => set({ ai: true, drawer: 'ai', chat: note.id === 'space' ? u.chat : 'welcome' })}
        >
          <Spark size={19} />
          {width > 650 ? '知流 AI' : ''}
        </button>
      )}
      {(u.focus || !u.library || width < 980 || (u.ai && width < 1170)) && <Tour short />}
    </header>
  )
}

function Toolbar({ sel, clear }) {
  const { set, show, width } = useRiver()
  const [more, expand] = useState(false)
  const format = (cmd, arg) => {
    const selObj = getSelection()
    selObj.removeAllRanges()
    selObj.addRange(sel.range)
    document.execCommand(cmd, false, arg)
    clear()
  }
  const actions = [
    [Bold, '加粗', 'bold'],
    [Italic, '斜体', 'italic'],
    [Underline, '下划线', 'underline'],
    [Highlighter, '高亮', 'hiliteColor', '#ffe292'],
    [Strikethrough, '删除线', 'strikeThrough'],
    [Heading2, '二级标题', 'formatBlock', 'h2'],
    [Quote, '引用', 'formatBlock', 'blockquote'],
    [List, '列表', 'insertUnorderedList'],
  ]
  return (
    <div
      role="toolbar"
      aria-label="选中文字"
      className="float format"
      style={{
        left: Math.max(9, Math.min(sel.x, width - (width < 640 ? 306 : 520))),
        top: Math.max(6, sel.y - (more ? 102 : 55)),
      }}
      onMouseDown={(e) => e.preventDefault()}
    >
      <button
        className="flat"
        onClick={() => {
          show('quick', { selection: sel.text, selectionIndex: sel.idx })
          clear()
        }}
      >
        <Spark size={17} />
        AI 改一下
      </button>
      <Icon
        icon={MessageSquarePlus}
        label="加入对话"
        onClick={() => {
          set({ ai: true, focus: false, drawer: 'ai', attach: sel.text, chat: 'welcome' })
          clear()
        }}
      />
      {actions.slice(0, width < 640 && !more ? 2 : actions.length).map(([I, label, cmd, arg]) => (
        <Icon size={16} icon={I} key={cmd} label={label} onClick={() => format(cmd, arg)} />
      ))}
      {width < 640 && <Icon icon={Ellipsis} label="更多格式" onClick={() => expand(!more)} />}
    </div>
  )
}

function Block({ block, index, afterEdit }) {
  const { show, flash } = useRiver()
  const [kind, value] = block
  if (kind === 'image')
    return (
      <figure>
        <button aria-label="放大插图" onClick={() => show('image')}>
          <img src={sketch} alt={value} />
        </button>
      </figure>
    )
  if (kind === 'table')
    return (
      <div className="table-wrap">
        <table>
          <tbody>
            {value.map((row, i) => (
              <tr key={i}>
                {row.map((cell, j) => (
                  <td key={j}>{cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )
  if (kind === 'code')
    return (
      <div className="code">
        <div className="row">
          HTTP{' '}
          <Icon
            icon={Copy}
            size={15}
            className="end"
            label="复制代码"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(value)
                flash('已复制代码')
              } catch {
                flash('请手动选中代码复制')
              }
            }}
          />
        </div>
        <pre>
          {value.split('\n').map((l, i) => (
            <div key={i}>
              <span>{i + 1}</span>
              <b>{l.split(' ')[0]}</b> {l.slice(l.indexOf(' ') + 1)}
            </div>
          ))}
        </pre>
      </div>
    )
  const Tag = { h: 'h2', q: 'blockquote', list: 'li', p: 'p' }[kind]
  return (
    <Tag
      id={'para' + index}
      data-index={index}
      data-placeholder={kind === 'p' ? '写点什么…' : ''}
      className={kind === 'list' ? 'bullet' : ''}
      contentEditable
      suppressContentEditableWarning
      onPaste={(e) => {
        e.preventDefault()
        document.execCommand('insertText', false, e.clipboardData.getData('text/plain'))
      }}
      onDrop={(e) => e.preventDefault()}
      onBlur={(e) => afterEdit(index, e.currentTarget.innerText)}
    >
      {value}
    </Tag>
  )
}
function ReadingIndex({ active }) {
  const { note } = useRiver()
  if (!note.blocks.some((row) => row[0] === 'h')) return null
  return (
    <nav className="reading-index" aria-label="章节导航">
      <h3>本文目录</h3>
      {note.blocks.map(
        ([kind, title], i) =>
          kind === 'h' && (
            <button
              key={i}
              aria-current={active === i ? 'location' : undefined}
              onClick={() => document.getElementById('para' + i)?.scrollIntoView({ block: 'start' })}
            >
              <span className="ellipsis">{title}</span>
            </button>
          ),
      )}
    </nav>
  )
}
function Document() {
  const { u, note, change, set, show } = useRiver()
  const [sel, select] = useState(null)
  const [active, chapter] = useState(-1)
  const follow = (e) => {
    select(null)
    const area = e.currentTarget
    const headings = [...area.querySelectorAll('h2[data-index]')]
    const current =
      area.scrollTop + area.clientHeight >= area.scrollHeight - 1
        ? headings.at(-1)
        : headings.filter((el) => el.getBoundingClientRect().y < area.getBoundingClientRect().y + 100).at(-1)
    chapter(Number(current?.dataset.index ?? -1))
  }
  const title = useRef()
  useLayoutEffect(() => {
    if (u.editTitle) {
      title.current?.select()
      set({ editTitle: false })
    }
  }, [note.id])
  const pick = () => {
    const s = getSelection()
    if (!s.rangeCount || !s.toString().trim()) return select(null)
    const range = s.getRangeAt(0)
    const rect = range.getBoundingClientRect()
    const idx = range.startContainer.parentElement.closest('[data-index]')?.dataset.index
    if (idx === undefined) return
    select({ x: rect.x, y: rect.y, text: s.toString(), range: range.cloneRange(), idx: Number(idx) })
  }
  const afterEdit = (index, text) => {
    if (note.blocks[index][1] !== text)
      change({ blocks: note.blocks.map((b, i) => (i === index ? [b[0], text] : b)) })
  }
  useEffect(() => {
    const clear = (e) => {
      if (!e.target.closest('.format')) select(null)
    }
    document.addEventListener('pointerdown', clear)
    return () => document.removeEventListener('pointerdown', clear)
  }, [])
  return (
    <div className="paper" onScroll={follow} onKeyDown={(e) => e.key === 'Escape' && select(null)}>
      <article className="article rise">
        <textarea
          rows="1"
          className="note-title"
          ref={title}
          aria-label="笔记标题"
          value={note.title}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault()
              document.querySelector('[data-index]')?.focus()
            }
          }}
          onBlur={() => !note.title.trim() && change({ title: '未命名笔记' })}
          onChange={(e) => change({ title: e.target.value.replaceAll('\n', '') })}
        />
        <div className="meta">
          <span>
            <CalendarDays size={14} />
            {note.fresh ? '今天' : '2026 年 12 月 12 日'}
          </span>
          <i />
          {note.tags.map((t) => (
            <button onClick={() => show('tags')} key={t}>
              <Hash size={13} />
              {t}
            </button>
          ))}
          <Icon icon={Plus} size={15} label="添加标签" onClick={() => show('tags')} />
        </div>
        <div
          className="prose"
          onPointerUp={() => requestAnimationFrame(pick)}
          onKeyUp={(e) => e.shiftKey && pick()}
        >
          {note.blocks.map((b, i) => (
            <Block key={i + b[0]} block={b} index={i} afterEdit={afterEdit} />
          ))}
        </div>
        <div className="doc-foot">
          {[
            [Paperclip, '附件', 'files'],
            [Link2, '关联笔记', 'links'],
            [History, '版本历史', 'versions'],
          ].map(([I, text, id]) => (
            <button className="flat" key={id} onClick={() => show(id)}>
              <I size={16} />
              {text}
            </button>
          ))}
        </div>
      </article>
      <ReadingIndex active={active} />
      {sel && (
        <Toolbar
          sel={sel}
          clear={() => {
            select(null)
            getSelection().removeAllRanges()
          }}
        />
      )}
    </div>
  )
}
function Resize({ side }) {
  const { set, u } = useRiver()
  const left = side === 'left',
    min = left ? 216 : 310,
    max = left ? 350 : 510
  const move = (value) => set({ [side]: Math.min(max, Math.max(min, value)) })
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label={left ? '知识库宽度' : '助手宽度'}
      aria-orientation="vertical"
      aria-valuenow={u[side] || (left ? 250 : 360)}
      aria-valuemin={min}
      aria-valuemax={max}
      className={'grip ' + side}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId)
        e.preventDefault()
      }}
      onPointerMove={(e) => {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) move(left ? e.clientX : innerWidth - e.clientX)
      }}
      onKeyDown={(e) => {
        if (['ArrowRight', 'ArrowLeft'].includes(e.key))
          move((u[side] || (left ? 250 : 360)) + (left === (e.key === 'ArrowRight') ? 12 : -12))
      }}
    />
  )
}
export function Workspace() {
  const { u, note, width, set } = useRiver()
  if (u.empty || !note) return <Empty />
  const wide = width >= 980
  const both = width >= 1170
  const left = wide && u.library && (!u.ai || both)
  const hide = () => set({ drawer: null, ai: u.drawer === 'ai' ? false : u.ai })
  return (
    <div
      className={cx('workspace', u.focus && 'focus')}
      style={{ '--left': u.left && u.left + 'px', '--right': u.right && u.right + 'px' }}
    >
      {left && (
        <>
          <Library />
          <Resize side="left" />
        </>
      )}
      <main className="center">
        <Top />
        <Document key={note.id} />
      </main>
      {wide && u.ai && (
        <>
          <Resize side="right" />
          <Assistant key={note.id} />
        </>
      )}
      {!wide && u.drawer && (
        <Sheet label={u.drawer === 'ai' ? '知流 AI' : '知识库'} className={'drawer ' + u.drawer} close={hide}>
          {u.drawer === 'ai' ? <Assistant /> : <Library />}
        </Sheet>
      )}
    </div>
  )
}
