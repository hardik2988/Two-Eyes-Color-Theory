// node hitch.mjs <url> <quality>: enter studio at one quality, record every frame for 12 s.
import { chromium } from 'playwright'
const [url, quality = 'medium'] = process.argv.slice(2)
const args = ['--ignore-gpu-blocklist', '--enable-webgl']
const browser = await chromium.launch({ args }).catch(() => chromium.launch({ args, channel: 'msedge' }))
const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage()
await page.addInitScript(q => localStorage.setItem('__q', q), quality)
await page.goto(url, { waitUntil: 'domcontentloaded' })
await page.waitForFunction(() => document.querySelector('.screen-boot')?.classList.contains('is-active') === false, undefined, { timeout: 40000 })
await page.evaluate(q => window.__game.game.setQuality(q), quality)
await page.getByRole('button', { name: 'Enter the studio' }).click()
await page.waitForFunction(() => window.__game?.game?.mode === 'playing')
const r = await page.evaluate(async () => {
  const w = window.__game.game.world
  const frames = []
  let last = performance.now()
  let lastArrival = -1
  const t0 = last
  await new Promise(res => {
    const f = now => {
      const gl = window.__game.game.renderer.gl
      const dt = now - last
      frames.push(dt); last = now
      if (dt > 50) (window.__spikes ??= []).push({ t: Math.round(now - t0), dt: Math.round(dt), calls: gl.info.render.calls, programs: gl.info.programs.length, q: window.__game.save?.data?.quality, shadowDirty: gl.shadowMap.needsUpdate })
      if (w.pendingModels?.length) lastArrival = now - t0
      if (now - t0 < 12000) requestAnimationFrame(f); else res()
    }
    requestAnimationFrame(f)
  })
  const steady = frames.slice(Math.floor(frames.length / 2))
  const s = [...steady].sort((a, b) => a - b)
  return {
    totalFrames: frames.length,
    lastModelArrivalMs: Math.round(lastArrival),
    firstHalfMaxMs: Math.round(Math.max(...frames.slice(0, frames.length / 2))),
    steadyAvgFps: +(1000 / (steady.reduce((a, b) => a + b, 0) / steady.length)).toFixed(1),
    steadyMaxMs: Math.round(s[s.length - 1]),
    steadyP99Ms: Math.round(s[Math.floor(s.length * 0.99)]),
    framesOver50ms: frames.filter(x => x > 50).length,
    spikes: (window.__spikes ?? []).slice(0, 12),
  }
})
console.log(quality, JSON.stringify(r))
await browser.close()
