import React, { useState, useEffect } from 'react'
import {
  ArrowRight,
  ArrowUpRight,
  ArrowLeft,
  Eye,
  EyeOff,
  LockKeyhole,
  Mail,
  KeyRound,
  ArrowUp,
} from 'lucide-react'
import { useRiver, Brand, Tour, Theme, Thumb, Icon, Action, NavLink, lake } from './kit'
import { groups, labelOf } from './scenes'

const demoMail = 'lin@example.com'
export function Login() {
  const { u, go, flash } = useRiver()
  const page = u.scene
  const reset = ['reset', 'newPassword'].includes(page)
  const signup = page === 'register' || u.signup
  const password = page === 'password' || page === 'newPassword'
  const code = ['verify', 'newPassword'].includes(page)
  const [reveal, show] = useState(false)
  const [left, time] = useState(60)
  useEffect(() => {
    if (!code) return
    const timer = setInterval(() => time((t) => Math.max(0, t - 1)), 1000)
    return () => clearInterval(timer)
  }, [code])
  const next = () => {
    if (code && reset) {
      go('password')
      flash('已演示重设流程，未修改真实密码')
    } else if (password || code) go(signup ? 'empty' : 'desk')
    else go(reset ? 'newPassword' : 'verify', { signup })
  }
  return (
    <div className="entry">
      <div className="cover">
        <img src={lake} alt="青山落日间，一只纸船划过水面" />
        <Brand />
      </div>
      <div className="entry-tools">
        <Theme />
        <Tour />
      </div>
      <div className="door">
        <div className="form rise">
          {page !== 'login' && (
            <Icon
              className="back"
              icon={ArrowLeft}
              label="返回"
              onClick={() =>
                go(reset ? (page === 'reset' ? 'password' : 'reset') : code && signup ? 'register' : 'login')
              }
            />
          )}
          <h1>{reset ? '重设密码' : code ? '输入验证码' : signup ? '创建账号' : '欢迎回来'}</h1>
          {code ? (
            <p>
              请使用 <b>{demoMail}</b> 的示例验证码
            </p>
          ) : (
            <p>{reset ? '通过登录邮箱验证身份' : signup ? '用邮箱注册知流' : '登录知流，继续上次的书写。'}</p>
          )}
          {!code ? (
            <>
              <label htmlFor="mail">邮箱地址</label>
              <div className="linefield">
                <Mail size={18} />
                <input
                  id="mail"
                  readOnly
                  autoComplete="off"
                  value={demoMail}
                  onKeyDown={(e) => e.key === 'Enter' && next()}
                />
              </div>
            </>
          ) : (
            <>
              <label>
                邮箱验证码
                <button
                  className="link end"
                  disabled={left > 0}
                  onClick={() => {
                    time(60)
                    flash('已重置示例验证码')
                  }}
                >
                  {left > 0 ? left + ' 秒后重发' : '重新发送'}
                </button>
              </label>
              <div className="digits" aria-label="示例验证码">
                {[4, 8, 2, 5, 1, 6].map((d) => (
                  <span key={d}>{d}</span>
                ))}
              </div>
            </>
          )}
          {password && (
            <>
              <label htmlFor="pass">
                {reset ? '新密码' : '密码'}
                {!reset && (
                  <button className="link end" onClick={() => go('reset')}>
                    忘记密码？
                  </button>
                )}
              </label>
              <div className="linefield">
                <LockKeyhole size={18} />
                <input
                  id="pass"
                  readOnly
                  value={reveal ? '仅供演示的密码' : '••••••••••'}
                  onKeyDown={(e) => e.key === 'Enter' && next()}
                />
                <Icon
                  icon={reveal ? EyeOff : Eye}
                  label={reveal ? '隐藏密码' : '显示密码'}
                  onClick={() => show(!reveal)}
                />
              </div>
            </>
          )}
          <button className="primary action enter" onClick={next}>
            {code && reset
              ? '保存新密码'
              : code && signup
                ? '创建账号'
                : password || code
                  ? '登录'
                  : '获取验证码'}
            <ArrowRight size={18} />
          </button>
          {!code && !reset && !signup && (
            <button className="action secondary-auth" onClick={() => go(password ? 'login' : 'password')}>
              {password ? <Mail size={17} /> : <KeyRound size={17} />}
              {password ? '邮箱验证码登录' : '密码登录'}
            </button>
          )}
          <div className="under">
            {reset ? (
              <button className="link" onClick={() => go('password')}>
                返回密码登录
              </button>
            ) : code ? (
              <button className="link" onClick={() => go(signup ? 'register' : 'login')}>
                更换邮箱
              </button>
            ) : signup ? (
              <>
                已有账号？{' '}
                <button className="link" onClick={() => go('login')}>
                  登录
                </button>
              </>
            ) : (
              <>
                还没有账号？{' '}
                <button className="link" onClick={() => go('register')}>
                  注册
                </button>
              </>
            )}
          </div>
        </div>
      </div>
      <footer className="entry-foot">
        仅演示，不发送邮件 <span /> <NavLink onClick={() => go('desk')}>直接体验工作台</NavLink>
      </footer>
    </div>
  )
}

export function Gallery() {
  const { go } = useRiver()
  return (
    <main className="catalog">
      <div className="bound">
        <header>
          <Brand />
          <Theme />
          <Action primary onClick={() => go('desk')}>
            进入工作台
            <ArrowUpRight size={16} />
          </Action>
        </header>
        <div className="intro">
          <h1>界面总览</h1>
          <p>
            选择一个场景直接体验。所有内容都是示例，刷新后还原。
            <br />按 <span className="key">⌘ /</span> 或 <span className="key">?</span> 可回到这里。
          </p>
        </div>
        <div className="grid">
          {groups.map(([group, name, scenes]) => (
            <section key={name}>
              <button className="preview" aria-label={'预览' + group} onClick={() => go(name)}>
                <Thumb name={name} />
              </button>
              <h2>{group}</h2>
              <div>
                {Object.entries(scenes).map(([id, label]) => (
                  <button key={id} onClick={() => go(id)}>
                    {label}
                  </button>
                ))}
              </div>
            </section>
          ))}
        </div>
        <footer>
          知流 NoteFlow　 /　交互设计预览{' '}
          <button onClick={() => go('site')}>
            查看官网 <ArrowUpRight size={14} />
          </button>
        </footer>
      </div>
    </main>
  )
}

const showcases = [
  [
    'desk',
    '对着笔记，直接问。',
    '问一句“小船为什么显眼”，点回答里的出处，回到你写下观察的那一段。',
    '试试对话',
  ],
  [
    'search',
    '从一个词，找回一页。',
    '记不清标题时，输入正文里的一两个词，先读一小段，再回原文。',
    '打开搜索',
  ],
  ['draft', '从提纲写到成稿。', '先定下章节，挑一节开始写。等你确认，再把草稿放进知识库。', '试写一章'],
  ['compare', '改了哪里，看得见。', '保留原文，逐段对照。改到满意，再应用到笔记。', '对照修改'],
  [
    'memory',
    '哪些事要记住，由你决定。',
    '查看 AI 记住的写作习惯。你可以随时更正、删除，或关闭长期记忆。',
    '查看记忆',
  ],
]

export function Site() {
  const { go } = useRiver()
  const [active, select] = useState(0)
  const [scene, title, text, action] = showcases[active]
  return (
    <main className="site">
      <header className="bound">
        <Brand />
        <Tour />
        <Action onClick={() => go('login')}>
          登录
          <ArrowUpRight size={15} />
        </Action>
      </header>
      <section className="site-hero bound">
        <div className="rise">
          <h1>
            把想法写下来，
            <br />
            让思绪接着流动<span>。</span>
          </h1>
          <p>
            知流是一款 AI 笔记工作台。
            <br />
            把散落的笔记连起来，从自己的积累里找到答案。
          </p>
          <Action primary onClick={() => go('desk')}>
            体验工作台 <ArrowRight size={17} />
          </Action>
        </div>
        <div className="hero-print">
          <img src={lake} alt="纸船穿过层层青山" />
        </div>
      </section>
      <section className="site-features bound">
        <nav>
          {['对话', '检索', '草稿', '修改', '记忆'].map((name, i) => (
            <button key={name} aria-pressed={active === i} onClick={() => select(i)}>
              {name}
            </button>
          ))}
        </nav>
        <div className="story rise" key={scene}>
          <div>
            <h2>{title}</h2>
            <p>{text}</p>
            <NavLink onClick={() => go(scene)}>{action}</NavLink>
          </div>
          <button className="screenshot" aria-label={labelOf(scene)} onClick={() => go(scene)}>
            <Thumb name={scene} />
          </button>
        </div>
      </section>
      <footer className="bound">
        <Brand />
        <button
          className="flat"
          onClick={(e) => e.target.closest('main').scrollTo({ top: 0, behavior: 'smooth' })}
        >
          回到顶部
          <ArrowUp size={16} />
        </button>
      </footer>
    </main>
  )
}
