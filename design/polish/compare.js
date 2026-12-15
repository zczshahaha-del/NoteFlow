// Runs inside the comparison frame. A style swap never recreates the React tree.
;(() => {
  const style = document.getElementById('refinement')
  const apply = (on) => {
    style.media = on ? 'all' : 'not all'
    document.documentElement.toggleAttribute('data-refined', on)
    window.dispatchEvent(new Event('preview-style'))
    // Existing title auto-size listens for resize, including after a type change.
    window.dispatchEvent(new Event('resize'))
  }
  const site = !document.getElementById('root')
  const options = new URLSearchParams(
    site ? location.search : document.getElementById('root').dataset.options,
  )
  apply(options.get('version') !== 'original')
  window.addEventListener('message', (e) => {
    if (e.source === parent && typeof e.data?.refined === 'boolean') apply(e.data.refined)
  })
  if (site) return
  window.scene = options.get('scene') || 'note'
  for (const key of ['localStorage', 'sessionStorage']) {
    const map = new Map()
    Object.defineProperty(window, key, {
      value: {
        getItem: (k) => map.get(k) ?? null,
        setItem: (k, v) => map.set(k, String(v)),
        removeItem: (k) => map.delete(k),
        clear: () => map.clear(),
        key: (i) => [...map.keys()][i] ?? null,
        get length() {
          return map.size
        },
      },
    })
  }
  localStorage.setItem('noteflow-theme-mode', options.get('theme') || 'light')
  document.addEventListener(
    'click',
    (event) => {
      const link = event.target.closest('a[href]')
      if (link && !link.getAttribute('href').startsWith('#')) event.preventDefault()
    },
    true,
  )
})()
