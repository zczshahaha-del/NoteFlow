listen(window, 'preview-style', () => {
  colors()
  textureDirty = true
  dirty = true
  render()
  wake()
})

// Injected inside the renderer in memory. Everything below is painted onto
// its existing texture, so the hem and the light follow the original mesh.
const isRefined = () =>
  document.documentElement.hasAttribute('data-refined') && !matchMedia('(forced-colors: active)').matches

function finishHem() {
  const dark = document.documentElement.classList.contains('theme-dark')
  tc.save()
  const fold = tc.createLinearGradient(0, 0, CW, CH * 0.24)
  for (const [offset, ink] of [
    [0, '#23394a0b'],
    [0.07, '#ffffff06'],
    [0.28, '#ffffff12'],
    [0.47, '#76675a04'],
    [0.76, '#fffef610'],
    [1, '#2e4e660c'],
  ])
    fold.addColorStop(offset, ink)
  tc.fillStyle = fold
  tc.fillRect(0, 0, CW, CH)
  // Shallow rolled edge, stitch highlights and needle holes.
  tc.lineWidth = 6
  tc.strokeStyle = dark ? '#ffffff08' : '#74624e08'
  tc.strokeRect(4, 4, CW - 8, CH - 8)
  tc.strokeStyle = dark ? '#ffffff15' : '#ffffffed'
  tc.lineWidth = 1.35
  tc.strokeRect(7, 7, CW - 14, CH - 14)
  tc.lineCap = 'round'
  tc.setLineDash([2.8, 2.7])
  tc.lineWidth = 1
  tc.strokeStyle = dark ? '#070f1988' : '#ffffff'
  tc.strokeRect(9, 10, CW - 18, CH - 18)
  tc.strokeStyle = dark ? '#a7c7de72' : '#62849e98'
  tc.strokeRect(9, 9, CW - 18, CH - 18)
  tc.setLineDash([0.1, 5.4])
  tc.strokeStyle = dark ? '#172e4190' : '#475c6f88'
  tc.strokeRect(9, 9, CW - 18, CH - 18)
  tc.restore()
}

function finishButton(x, y, width) {
  tc.save()
  const button = new Path2D()
  button.roundRect(x, y, width, 48, palette.buttonRadius)
  tc.fillStyle = palette.button
  tc.shadowColor = '#173b5047'
  tc.shadowBlur = 10
  tc.shadowOffsetY = 4
  tc.fill(button)
  tc.shadowColor = 'transparent'
  const light = tc.createLinearGradient(0, y, 2, y + 48)
  light.addColorStop(0, '#ffffff27')
  light.addColorStop(0.55, '#ffffff00')
  light.addColorStop(1, '#123b5324')
  tc.fillStyle = light
  tc.fill(button)
  tc.clip(button)
  tc.lineWidth = 1.8
  tc.strokeStyle = '#153f5338'
  tc.stroke(button)
  tc.translate(0, 1.4)
  tc.strokeStyle = '#ffffff30'
  tc.lineWidth = 0.8
  tc.stroke(button)
  tc.restore()
}
