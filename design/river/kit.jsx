import React, { useContext, createContext, useRef, useLayoutEffect, useEffect, useState } from 'react'
import { LayoutGrid, X, ArrowUpRight, Check, ChevronDown, ArrowRight, Moon, Sun } from 'lucide-react'
import lake from './river.webp'
import sketch from './sketch.webp'

export { lake, sketch }
export const River = createContext(null)
export const useRiver = () => useContext(River)
export const cx = (...values) => values.filter(Boolean).join(' ')
export const useWidth = () => {
  const [width, setWidth] = useState(innerWidth)
  useEffect(() => {
    const resize = () => setWidth(innerWidth)
    addEventListener('resize', resize)
    return () => removeEventListener('resize', resize)
  }, [])
  return width
}
export function Mark({ size = 32 }) {
  return (
    <svg
      className="mark"
      width={size}
      height={size}
      viewBox="0 0 40 40"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M2 13Q3 6 10 4c9-2 12 3 21-1C26 15 13 8 2 18Z" />
      <path d="M2 23C13 12 25 22 38 5c0 4-1 10-6 14C24 26 12 20 2 32Z" />
      <path d="M6 36c10-13 21-3 32-16-1 10-6 15-16 15-7 0-10-2-16 1Z" />
    </svg>
  )
}
export function Spark({ size = 22 }) {
  return (
    <svg
      className="spark"
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M14 3Q15.5 15 27 17Q15.5 19 14 31Q12 19 1 17Q12 15 14 3" />
      <path d="M25 0Q26 6 32 7Q26 8 25 14Q24 8 18 7Q24 6 25 0" opacity=".68" />
    </svg>
  )
}
export function Brand({ small = false, onClick }) {
  const { go } = useRiver()
  return (
    <button className="brand" aria-label="知流官网" onClick={onClick || (() => go('site'))}>
      <Mark size={small ? 29 : 36} />
      <strong>知流</strong>
      {!small && <em>NoteFlow</em>}
    </button>
  )
}
export function Icon({ icon: I, label, onClick, size = 18, className, ...props }) {
  return (
    <button title={label} aria-label={label} className={cx('icon', className)} onClick={onClick} {...props}>
      <I size={size} />
    </button>
  )
}
export function Theme() {
  const { u, set } = useRiver()
  return (
    <Icon
      label={u.dark ? '切换浅色' : '切换深色'}
      icon={u.dark ? Sun : Moon}
      onClick={() => set({ dark: !u.dark })}
    />
  )
}
export function Tour({ short = false }) {
  const { go } = useRiver()
  return short ? (
    <Icon icon={LayoutGrid} label="界面总览" onClick={() => go('gallery')} />
  ) : (
    <button onClick={() => go('gallery')} className="flat tour">
      <LayoutGrid size={16} />
      界面总览
    </button>
  )
}
export function Thumb({ name }) {
  return window.previews[name] ? (
    <img className="thumb" src={window.previews[name]} alt="" />
  ) : (
    <span className="thumb placeholder">
      <Mark size={52} />
    </span>
  )
}
export function Sheet({ children, label, className = '', close, initial, side = false }) {
  const ref = useRef()
  useLayoutEffect(() => {
    const el = ref.current
    el.showModal()
    const focus = initial && el.querySelector(initial)
    if (window === window.top || navigator.userActivation?.isActive)
      (focus || el).focus({ preventScroll: true })
    return () => el.close()
  }, [])
  return (
    <dialog
      ref={ref}
      aria-label={label}
      className={cx('sheet', className, side && 'side')}
      onCancel={(e) => {
        e.preventDefault()
        close()
      }}
      onMouseDown={(e) => {
        if (e.target === ref.current && e.clientX !== 0 && e.clientY !== 0) {
          const r = ref.current.getBoundingClientRect()
          if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) close()
        }
      }}
    >
      {children}
    </dialog>
  )
}
export function Bar({ title, close, children }) {
  return (
    <div className="sheetbar">
      <h2>{title}</h2>
      {children}
      <Icon icon={X} label="关闭" onClick={close} />
    </div>
  )
}
export function Option({ icon: I, children, className, ...props }) {
  return (
    <button className={cx('option', className)} {...props}>
      {I && <I size={17} />}
      {children}
    </button>
  )
}
export function Action({ children, icon: I, primary = false, className, ...props }) {
  return (
    <button className={cx('action', primary && 'primary', className)} {...props}>
      {I && <I size={16} />}
      {children}
    </button>
  )
}
export function Tabs({ options, value, change, label }) {
  return (
    <div className="tabs" role="group" aria-label={label}>
      {Object.entries(options).map(([key, val]) => (
        <button key={key} aria-pressed={value === key} onClick={() => change(key)}>
          {val}
        </button>
      ))}
    </div>
  )
}
export function Select({ label, list, value, onChange }) {
  return (
    <label className="select">
      <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
        {list.map(([v, text]) => (
          <option key={v} value={v}>
            {text}
          </option>
        ))}
      </select>
      <ChevronDown size={16} />
    </label>
  )
}
export function NavLink({ children, onClick, external = false }) {
  return (
    <button className="text-link" onClick={onClick}>
      {children}
      {external ? <ArrowUpRight size={16} /> : <ArrowRight size={16} />}
    </button>
  )
}
export function Confirm({ title, detail, submit, back, action, destructive = false }) {
  return (
    <Sheet label={title} className="small confirm" close={back}>
      <Bar title={title} close={back} />
      <div className="fields">{detail}</div>
      <div className="sheetfoot">
        <Action onClick={back}>取消</Action>
        <Action primary className={destructive ? 'red' : ''} onClick={submit}>
          {action}
        </Action>
      </div>
    </Sheet>
  )
}
export function Choice({ active, children, onClick }) {
  return (
    <button className="option" aria-pressed={active} onClick={onClick}>
      {children}
      {active && <Check size={16} className="end" />}
    </button>
  )
}
