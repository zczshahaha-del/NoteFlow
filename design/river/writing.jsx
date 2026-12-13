import React, { useState, useRef, useEffect } from 'react'
import {
  ArrowLeft,
  ArrowUp,
  ArrowDown,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  History,
  Check,
  ListTree,
  SlidersHorizontal,
  Plus,
  Trash2,
  RotateCcw,
  Undo2,
  PenLine,
} from 'lucide-react'
import {
  Action,
  Icon,
  Tour,
  Sheet,
  Bar,
  Select,
  Tabs,
  Confirm,
  Choice,
  Spark,
  sketch,
  cx,
  useRiver,
} from './kit'
import { chapters, rewrite } from './scenes'

const course = '读懂山水画的留白'
function Prompt({ hint, submit }) {
  const [value, type] = useState('')
  const send = () => {
    if (value.trim()) {
      submit()
      type('')
    }
  }
  return (
    <div className="prompt">
      <Spark size={20} />
      <input
        className="grow"
        placeholder={hint}
        value={value}
        aria-label="继续修改"
        onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && send()}
        onChange={(e) => type(e.target.value)}
      />
      <Icon icon={ArrowUp} label="按要求修改" disabled={!value.trim()} className="send" onClick={send} />
    </div>
  )
}
export function Writing() {
  const { u } = useRiver()
  return u.view === 'draft' ? <Draft /> : <Review />
}
function Draft() {
  const { u, set, show, go, width, flash } = useRiver()
  const parts = u.parts || chapters
  const selected = Math.min(u.index || 0, parts.length - 1)
  const current = parts[selected]
  const [finished, mark] = useState([chapters[0][0]])
  const [pending, load] = useState(false)
  const [ready, readyToSave] = useState(false)
  const [suggestion, suggest] = useState('')
  const [drawer, toggle] = useState(false)
  const timer = useRef()
  const done = parts.filter(([t]) => finished.includes(t)).length
  const next = () => {
    const checked = new Set([...finished, current[0]])
    mark([...checked])
    const num = parts.findIndex((p) => !checked.has(p[0]))
    if (num !== -1) set({ index: num })
    else readyToSave(true)
  }
  const complete = () => {
    if (pending) {
      clearTimeout(timer.current)
      load(false)
      return
    }
    load(true)
    timer.current = setTimeout(() => {
      load(false)
      readyToSave(true)
      mark(parts.map((c) => c[0]))
    }, 870)
  }
  useEffect(() => () => clearTimeout(timer.current), [])
  const edit = (idx, value) => {
    set({ parts: parts.map((p, i) => (selected === i ? p.map((v, j) => (j === idx ? value : v)) : p)) })
  }
  const pick = (index) => {
    set({ index })
    toggle(false)
    suggest('')
  }
  const tree = (
    <div className="chapters">
      <div className="chapters-head row">
        <span>章节目录</span>
        <Icon
          className="end"
          icon={SlidersHorizontal}
          label="管理大纲"
          onClick={() => {
            toggle(false)
            show('organize')
          }}
        />
      </div>
      <h2>{course}</h2>
      <div className="progress">
        <i style={{ width: (100 * done) / parts.length + '%' }} />
      </div>
      <small>
        已确认 {done} / {parts.length} 章
      </small>
      <div className="chapter-list">
        {parts.map(([title], i) => (
          <button key={i} aria-pressed={selected === i} onClick={() => pick(i)}>
            <span>{String(i + 1).padStart(2, '0')}</span>
            {title}
            {finished.includes(title) && <Check size={15} />}
          </button>
        ))}
      </div>
    </div>
  )
  return (
    <main className="writing">
      <div className="write-head row">
        <Icon icon={ArrowLeft} label="回到对话" onClick={() => go('brief')} />
        <div className="write-label grow">
          <Spark size={21} />
          AI 草稿
        </div>
        {width > 730 && (
          <small>{pending ? '正在生成剩余章节…' : ready ? '所有章节已就绪' : '未保存到知识库'}</small>
        )}
        {!ready && <Action onClick={complete}>{pending ? '停止' : '完成草稿'}</Action>}
        <Action primary onClick={() => show('save')}>
          {width > 580 ? '保存为笔记' : '保存'}
        </Action>
        <Tour short />
      </div>
      <div className="draft-body">
        {width >= 850 ? (
          tree
        ) : (
          <>
            <div className="chapter-compact row">
              <button className="flat" onClick={() => toggle(true)}>
                <ListTree size={17} />第 {selected + 1} 章 <ChevronDown size={14} />
              </button>
              <button className="flat end" onClick={() => show('organize')}>
                管理大纲
              </button>
            </div>
            {drawer && (
              <Sheet label="章节目录" close={() => toggle(false)}>
                {tree}
              </Sheet>
            )}
          </>
        )}
        <div className="chapter">
          <div className="chapter-scroll" key={selected}>
            <article className="chapter-article prose rise">
              <div className="folio">
                第 {String(selected + 1).padStart(2, '0')} 章<span />
              </div>
              <h1>{current[0]}</h1>
              <p
                contentEditable="plaintext-only"
                suppressContentEditableWarning
                onBlur={(e) => edit(2, e.currentTarget.innerText)}
              >
                {current[2]}
              </p>
              {selected < 3 && <img className="ill" src={sketch} alt="江心与小舟" />}
              <h2>
                {['遮住小船试一试', '挪动小船', '试着把远山描黑', '把文字分成两组', '退后一步再看'][
                  selected
                ] || '动手试试'}
              </h2>
              <p
                contentEditable="plaintext-only"
                suppressContentEditableWarning
                onBlur={(e) => edit(3, e.currentTarget.innerText)}
              >
                {current[3]}
              </p>
              {suggestion && (
                <div className="notice">
                  {suggestion}
                  <div className="row">
                    <button
                      className="link"
                      onClick={() => {
                        edit(3, suggestion)
                        suggest('')
                      }}
                    >
                      采用
                    </button>
                    <button className="flat" onClick={() => suggest('')}>
                      保留当前段落
                    </button>
                  </div>
                </div>
              )}
            </article>
          </div>
          <div className="write-bottom">
            <div className="row step">
              <Icon
                icon={ChevronLeft}
                disabled={!selected}
                label="上一章"
                onClick={() => pick(selected - 1)}
              />
              <small>
                {selected + 1} / {parts.length}
              </small>
              <Icon
                icon={ChevronRight}
                disabled={selected + 1 === parts.length}
                label="下一章"
                onClick={() => pick(selected + 1)}
              />
              <button className="flat end" onClick={() => suggest('再做一次小练习。' + current[1])}>
                <RotateCcw size={15} />
                重新生成
              </button>
              <Action primary={false} icon={Check} onClick={next}>
                {width > 420 ? '确认本章' : '确认'}
              </Action>
            </div>
            <Prompt
              hint="告诉知流，这一章还可以怎么改…"
              submit={() => {
                suggest('先试着观察一分钟。' + current[1])
                flash('已生成示例修改')
              }}
            />
          </div>
        </div>
      </div>
    </main>
  )
}
export function DraftSheet() {
  const { u, close, set, folders, newNote, flash } = useRiver()
  const [title, type] = useState(course)
  const [dest, choose] = useState(folders[0]?.id)
  const [parts, update] = useState(u.parts || chapters)
  const [text, add] = useState('')
  const [removed, stash] = useState([])
  const shift = (i, j) => {
    const copy = parts.slice()
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
    update(copy)
  }
  if (u.layer === 'save')
    return (
      <Sheet className="small" label="保存为笔记" close={close}>
        <Bar title="保存为笔记" close={close} />
        <div className="fields">
          <label htmlFor="draft-name">笔记标题</label>
          <input className="input" id="draft-name" value={title} onChange={(e) => type(e.target.value)} />
          <label>保存位置</label>
          <Select label="保存位置" list={folders.map((f) => [f.id, f.name])} value={dest} onChange={choose} />
        </div>
        <div className="sheetfoot">
          <Action onClick={close}>继续编辑</Action>
          <Action
            primary
            disabled={!title.trim()}
            onClick={() => {
              newNote(
                title,
                parts.flatMap(([h, _, a, b]) => [
                  ['h', h],
                  ['p', a],
                  ['p', b],
                ]),
                dest,
              )
              flash('已加入示例知识库')
            }}
          >
            确认保存
          </Action>
        </div>
      </Sheet>
    )
  return (
    <Sheet label="管理大纲" close={close}>
      <Bar title="管理大纲" close={close} />
      <div className="fields outline-editor">
        {parts.map((p, i) => (
          <div className="row part" key={i}>
            <small>{String(i + 1).padStart(2, '0')}</small>
            <input
              aria-label={'第' + (i + 1) + '章名称'}
              className="grow"
              value={p[0]}
              onChange={(e) =>
                update(parts.map((item, j) => (j === i ? [e.target.value, ...item.slice(1)] : item)))
              }
            />
            <Icon label="上移章节" icon={ArrowUp} size={16} disabled={!i} onClick={() => shift(i, i - 1)} />
            <Icon
              label="下移章节"
              icon={ArrowDown}
              size={16}
              disabled={i === parts.length - 1}
              onClick={() => shift(i, i + 1)}
            />
            <Icon
              label="移除章节"
              icon={Trash2}
              size={16}
              disabled={parts.length === 1}
              onClick={() => {
                stash([p, ...removed])
                update(parts.filter((_, j) => i !== j))
              }}
            />
          </div>
        ))}
        <div className="row linefield">
          <Plus size={17} />
          <input placeholder="新章节名称" value={text} onChange={(e) => add(e.target.value)} />
          <button
            className="link"
            disabled={!text.trim()}
            onClick={() => {
              update([
                ...parts,
                [text.trim(), '观察身边的细节。', '从一个熟悉的场景开始。', '写下给你印象最深的一处细节。'],
              ])
              add('')
            }}
          >
            添加
          </button>
        </div>
        {removed.length > 0 && (
          <button
            className="flat"
            onClick={() => {
              update([...parts, removed[0]])
              stash(removed.slice(1))
            }}
          >
            恢复上一章
          </button>
        )}
      </div>
      <div className="sheetfoot">
        <Action onClick={close}>取消</Action>
        <Action
          primary
          disabled={parts.some((p) => !p[0].trim())}
          onClick={() => set({ parts, layer: null, index: 0 })}
        >
          更新大纲
        </Action>
      </div>
    </Sheet>
  )
}
function Review() {
  const { u, go, note, change, width, flash } = useRiver()
  const index = note.blocks.findIndex((b) => b[0] === 'p')
  const paragraph = String(note.blocks[index]?.[1] || '')
  const variants = [
    paragraph,
    note.id === 'space' ? rewrite : '从一个问题开始。' + paragraph,
    note.id === 'space'
      ? '江面那么宽，我却先看见了一叶小舟。水只画了几道波纹，余下的全是空白。'
      : paragraph.replace(/。.+$/, '。'),
  ]
  const [edits, record] = useState(variants.slice(0, 2))
  const [active, select] = useState(1)
  const [dialog, open] = useState(null)
  const [view, switchTo] = useState(u.compare || 'compare')
  const draft = edits[active]
  const diff = view === 'diff'
  const back = () => go('read', { note: note.id })
  const apply = () => {
    change({ blocks: note.blocks.map((b, i) => (i === index ? ['p', draft] : b)) })
    back()
    flash('已应用到示例笔记')
  }
  const saveEdit = (text) => record((existing) => existing.map((old, i) => (i === active ? text : old)))
  const block = (original) => (
    <section className={cx('column', original ? 'before' : 'after')}>
      <div className="row">
        <span>{original ? '原文' : '修改稿'}</span>
        {!original && (
          <small>
            <PenLine size={13} />
            可编辑
          </small>
        )}
      </div>
      <div className="prose">
        <h1>{note.title}</h1>
        {original ? (
          <p className="removed">{paragraph}</p>
        ) : (
          <p
            className="added"
            key={active}
            suppressContentEditableWarning
            contentEditable="plaintext-only"
            onInput={(e) => saveEdit(e.currentTarget.innerText)}
          >
            {draft}
          </p>
        )}
        {note.blocks[1]?.[0] === 'image' && <img className="ill" src={sketch} alt="江上行舟" />}
        {note.blocks
          .slice(index + 1)
          .filter((b) => b[0] === 'p' || b[0] === 'h')
          .slice(0, 3)
          .map(([type, t], i) => (type === 'p' ? <p key={i}>{t}</p> : <h2 key={i}>{t}</h2>))}
      </div>
    </section>
  )
  return (
    <main className="writing review">
      <div className="write-head row">
        <Icon label="返回笔记" icon={ArrowLeft} onClick={back} />
        <div className="write-label grow">
          <Spark size={21} />
          修改预览
        </div>
        <Action onClick={() => open('discard')}>放弃</Action>
        <Action primary onClick={apply} disabled={!draft.trim() || draft === paragraph}>
          {width > 600 ? '应用到笔记' : '应用'}
        </Action>
        <Tour short />
      </div>
      <div className="review-head row">
        <Tabs
          label="审阅方式"
          options={{ revision: '修改稿', compare: '原文对照', diff: '逐行差异' }}
          value={view}
          change={switchTo}
        />
        <Icon
          icon={Undo2}
          className="end"
          label="撤销上次修改"
          disabled={!active}
          onClick={() => select(active - 1)}
        />
        <Icon icon={History} label="修改记录" onClick={() => open('history')} />
      </div>
      <div className="review-scroll" key={view}>
        {diff ? (
          <div className="lines rise">
            <h1>{note.title}</h1>
            <div className="removed">
              <span>− 01</span>
              <p>{paragraph}</p>
            </div>
            <div className="added">
              <span>+ 01</span>
              <p>{draft}</p>
            </div>
          </div>
        ) : (
          <div className={cx('columns rise', view === 'revision' && 'single')}>
            {view === 'compare' && block(true)}
            {block(false)}
          </div>
        )}
      </div>
      <div className="write-bottom">
        <Prompt
          hint="继续修改，例如「开头再短一点」"
          submit={() => {
            record([...edits, variants[2]])
            select(edits.length)
            flash('已生成更短的示例开头')
          }}
        />
      </div>
      {dialog === 'discard' && (
        <Confirm
          title="放弃这次修改？"
          detail="原笔记会保留。"
          action="放弃修改"
          destructive
          back={() => open(null)}
          submit={back}
        />
      )}
      {dialog === 'history' && (
        <Sheet label="修改记录" close={() => open(null)} className="small">
          <Bar title="修改记录" close={() => open(null)} />
          <div className="fields">
            {edits.map((t, i) => (
              <Choice
                active={i === active}
                key={i}
                onClick={() => {
                  select(i)
                  open(null)
                }}
              >
                <span>
                  {i ? '第 ' + i + ' 稿' : '原文'}　{t.slice(0, 18)}…
                </span>
              </Choice>
            ))}
          </div>
        </Sheet>
      )}
    </main>
  )
}
