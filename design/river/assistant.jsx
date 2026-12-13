import React, { useState, useRef, useEffect } from 'react'
import {
  Plus,
  History,
  PanelRightClose,
  Copy,
  RotateCw,
  FileText,
  ArrowUpRight,
  ChevronDown,
  Mic,
  ArrowUp,
  NotebookPen,
  Search,
  MessageCircle,
  Waypoints,
  X,
  FilePenLine,
  ArrowRight,
  SquarePen,
  BookOpen,
  ListTree,
  Square,
  AudioLines,
} from 'lucide-react'
import { useRiver, Icon, Spark, Action, Choice } from './kit'
import { chapters } from './scenes'

const answer = '小船四周留出了整片江面，目光从松枝移开后，很自然地落在唯一清晰的轮廓上。'
const follow =
  '可以做个小实验。用手指挡住小船，看看画里的水面还像不像水。再把手指移开，注意远山和近岸之间的距离。'
export function Assistant() {
  const { u, set, show, go, note, change, flash, width } = useRiver()
  const [mode, modeTo] = useState(false)
  const [menu, toggleMenu] = useState(false)
  const [busy, wait] = useState(false)
  const [mic, listen] = useState(false)
  const [context, cite] = useState(true)
  const [text, type] = useState('')
  const [messages, append] = useState([])
  const log = useRef(),
    field = useRef(),
    timer = useRef()
  const jump = (index) => {
    if (width < 980) set({ drawer: null, ai: false })
    requestAnimationFrame(() => {
      const el = document.getElementById('para' + index)
      el?.scrollIntoView({ block: 'center' })
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches)
        el?.animate([{ backgroundColor: 'var(--mark)' }, { backgroundColor: 'transparent' }], {
          duration: 2100,
        })
    })
  }
  useEffect(() => () => clearTimeout(timer.current), [])
  useEffect(() => {
    if (log.current && messages.length) log.current.scrollTop = log.current.scrollHeight
  }, [messages, busy])
  useEffect(() => {
    append([])
    wait(false)
    clearTimeout(timer.current)
  }, [u.chat])
  const send = (query) => {
    if (!query.trim()) return
    type('')
    listen(false)
    wait(true)
    append((a) => [...a, { question: query }])
    timer.current = setTimeout(() => {
      wait(false)
      if (/改写|润色|修改/.test(query)) {
        go('compare', { note: note.id })
        return
      }
      if (/章节|起草|课程|提纲|写一篇/.test(query)) {
        set({ chat: 'brief' })
        return
      }
      append((a) => [
        ...a,
        { answer: mode ? '在《山水画里的留白》和《版式中的节奏感》里，都能找到疏密对比的例子。' : follow },
      ])
    }, 720)
  }
  const cancel = () => {
    clearTimeout(timer.current)
    wait(false)
    append((a) => [...a, { cancelled: true }])
  }
  const restart = () => {
    clearTimeout(timer.current)
    set({ chat: 'welcome', attach: null })
    wait(false)
    append([])
    type('')
    listen(false)
    field.current?.focus()
  }
  const tools = (content) => (
    <div className="chat-actions">
      <Icon
        label="复制回答"
        icon={Copy}
        size={15}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(content)
            flash('已复制回答')
          } catch {
            flash('可直接选中回答复制')
          }
        }}
      />
      <Icon
        label="插入正文"
        icon={NotebookPen}
        size={16}
        onClick={() => {
          change({ blocks: [...note.blocks, ['p', content]] })
          jump(note.blocks.length)
          flash('已插入示例笔记末尾')
        }}
      />
      <Icon label="重新回答" icon={RotateCw} size={15} onClick={() => send('换一个角度解释')} />
      <Icon label="任务进度" icon={Waypoints} size={16} onClick={() => show('trace')} />
    </div>
  )
  return (
    <aside
      className="assistant"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && menu) {
          e.stopPropagation()
          e.preventDefault()
          toggleMenu(false)
        }
      }}
    >
      <header className="assistant-head row">
        <Spark size={23} />
        <strong>知流 AI</strong>
        <Icon label="新建对话" className="end" icon={SquarePen} onClick={restart} />
        <Icon label="历史对话" icon={History} onClick={() => show('history')} />
        <Icon
          label="收起知流 AI"
          icon={width < 980 ? X : PanelRightClose}
          onClick={() => set({ ai: false, drawer: null })}
        />
      </header>
      <div className="chat-log" ref={log} onClick={() => toggleMenu(false)}>
        {u.chat === 'welcome' && !messages.length && (
          <div className="hello rise">
            <Spark size={35} />
            <h2>从哪里开始？</h2>
            {[
              [BookOpen, '概括这篇笔记', () => send('概括这篇笔记')],
              [
                Search,
                '从知识库查找相关内容',
                () => {
                  modeTo(true)
                  send('还有哪些笔记谈到了留白？')
                },
              ],
              [ListTree, '起草一篇新笔记', () => set({ chat: 'brief' })],
              [FilePenLine, '润色当前笔记', () => go('compare', { note: note.id })],
            ].map(([I, label, fn]) => (
              <button key={label} onClick={fn}>
                <I size={17} />
                {label}
                <ArrowUpRight size={15} />
              </button>
            ))}
          </div>
        )}
        {u.chat === 'brief' ? (
          <>
            <div className="bubble">把这篇观察整理成一堂入门课。</div>
            <div className="reply">
              <p>可以从看画的小练习开始，最后把同样的方法用到排版上。</p>
            </div>
            <div className="brief">
              <small>
                <Spark size={16} />
                写作提纲
              </small>
              <h3>读懂山水画的留白</h3>
              {chapters.map(([title], i) => (
                <p key={title}>
                  <span>0{i + 1}</span>
                  {title}
                </p>
              ))}
              <Action primary onClick={() => go('draft')}>
                进入草稿 <ArrowRight size={16} />
              </Action>
            </div>
          </>
        ) : (
          u.chat !== 'welcome' && (
            <>
              <div className="bubble">这幅画里，为什么我会先看到那么小的一条船？</div>
              {u.chat === 'retry' ? (
                <div className="reply">
                  <p>画里最深的墨色在左边。视线沿着松枝走到江面上，</p>
                  <div className="interrupted">回复中断，已保留上面的内容。</div>
                  <Action icon={RotateCw} onClick={() => set({ chat: 'chat' })}>
                    重试
                  </Action>
                </div>
              ) : (
                <div className="reply">
                  <p>因为画里最空的地方，恰好放着最值得看的东西。</p>
                  <p>
                    <strong>先看方向。</strong> 松枝向右伸，远山向左收。两条线都把目光引向了江心。
                    <button className="cite" onClick={() => jump(6)}>
                      1
                    </button>
                  </p>
                  <p>
                    <strong>再看疏密。</strong>{' '}
                    左岸的树和石头挤在一起，小船却独占了一整片水面。哪怕只是几笔，也足够让视线停下来。
                  </p>
                  <button className="source" onClick={() => jump(6)}>
                    <FileText size={16} />
                    <span className="ellipsis">山水画里的留白</span>
                    <span>·</span>
                    <span className="ellipsis">视线在哪里停下</span>
                    <ArrowUpRight size={15} />
                  </button>
                  {tools(answer)}
                </div>
              )}
            </>
          )
        )}
        {messages.map((m, i) =>
          m.question ? (
            <div key={i} className="bubble">
              {m.question}
            </div>
          ) : m.cancelled ? (
            <small key={i}>已停止生成</small>
          ) : (
            <div className="reply rise" key={i}>
              <small>示例回复</small>
              <p>{m.answer}</p>
              {tools(m.answer)}
            </div>
          ),
        )}
        {busy && (
          <div className="row">
            <Spark size={16} />
            <small>正在整理…</small>
          </div>
        )}
      </div>
      <div className="compose-area">
        {menu && (
          <div className="float modes">
            <Choice
              active={!mode}
              onClick={() => {
                modeTo(false)
                toggleMenu(false)
              }}
            >
              <MessageCircle size={16} />
              对话
            </Choice>
            <Choice
              active={mode}
              onClick={() => {
                modeTo(true)
                toggleMenu(false)
              }}
            >
              <Search size={16} />
              全库搜索
            </Choice>
          </div>
        )}
        <div className="composer" onFocus={(e) => e.target === field.current && toggleMenu(false)}>
          {(u.attach || (context && !mode)) && (
            <div className="context">
              <FileText size={14} />
              <span className="ellipsis">{u.attach || note.title}</span>
              <Icon
                label="移除引用"
                icon={X}
                size={13}
                onClick={() => (u.attach ? set({ attach: null }) : cite(false))}
              />
            </div>
          )}
          <textarea
            rows="2"
            ref={field}
            aria-label="消息输入框"
            value={text}
            onChange={(e) => type(e.target.value)}
            placeholder={mic ? '听写演示中…' : mode ? '从全部笔记中查找…' : '问问知流…'}
            onKeyDown={(e) => {
              if (!busy && e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                send(text)
              }
            }}
          />
          <div className="composer-tools row">
            {(!context || mode) && (
              <Icon
                label="引用当前笔记"
                icon={Plus}
                onClick={() => {
                  cite(true)
                  modeTo(false)
                }}
              />
            )}
            <button className="flat" aria-expanded={menu} onClick={() => toggleMenu(!menu)}>
              {mode ? <Search size={15} /> : <MessageCircle size={15} />}
              {mode ? '全库搜索' : '对话'}
              <ChevronDown size={14} />
            </button>
            <Icon
              label="语音输入示例"
              icon={mic ? AudioLines : Mic}
              className="end"
              aria-pressed={mic}
              onClick={() => {
                listen(!mic)
                type(mic ? '' : '帮我把这段话改写得更简洁')
              }}
            />
            <Icon
              label={busy ? '停止生成' : '发送'}
              icon={busy ? Square : ArrowUp}
              className="send"
              disabled={!text.trim() && !busy}
              onClick={() => (busy ? cancel() : send(text))}
            />
          </div>
        </div>
      </div>
    </aside>
  )
}
