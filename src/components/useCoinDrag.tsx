import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { canFlow, type CoinMap } from '../selectors'
import { haptic } from '../telegram'
import type { Coin } from '../types'
import { Spring, VelocityTracker } from '../utils/spring'
import { CoinDisc } from './Coin'

const LONG_PRESS = 220
/** Мышь: удержание категории на месте открывает редактор (на таче — поднять и отпустить на месте) */
const EDIT_PRESS = 450
const SLOP = 8
const SCROLL_EDGE = 72
const SCROLL_SPEED = 850 // CSS px / s at the very edge

interface Options {
  map: CoinMap
  onTap: (coin: Coin) => void
  onDrop: (from: Coin, to: Coin) => void
  onLongPress?: (coin: Coin) => void
}

interface Gesture {
  coin: Coin
  el: HTMLElement
  disc: HTMLElement
  pointerId: number
  sx: number
  sy: number
  offX: number
  offY: number
  originX: number
  originY: number
  mouse: boolean
  started: boolean
  /** после подъёма палец ушёл дальше SLOP — это перетаскивание, а не «поднял и отпустил» */
  moved?: boolean
  longPressed?: boolean
  timer?: ReturnType<typeof setTimeout>
  over: string | null
}

/**
 * Перетаскивание монет. Тач: удержание 220 мс, затем монета «поднимается» и следует за пальцем 1:1
 * (с учётом точки захвата). Мышь: начинаем после сдвига на 8 px. Отпустили мимо — монета
 * возвращается пружиной, унаследовав скорость пальца. Категорию, поднятую и отпущенную на месте,
 * открываем в редакторе (onLongPress).
 */
export function useCoinDrag(options: Options) {
  const opts = useRef(options)
  opts.current = options
  const [source, setSource] = useState<Coin | null>(null)
  const [overId, setOverId] = useState<string | null>(null)
  const ghost = useRef<HTMLDivElement>(null)
  const g = useRef<Gesture | null>(null)
  const pos = useRef({ x: 0, y: 0, s: 1, o: 1 })
  const tracker = useRef(new VelocityTracker())

  const paint = () => {
    const el = ghost.current
    if (!el) return
    const { x, y, s, o } = pos.current
    el.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${s})`
    el.style.opacity = String(o)
  }
  const springs = useRef({
    x: new Spring(0, (v) => ((pos.current.x = v), paint())),
    y: new Spring(0, (v) => ((pos.current.y = v), paint())),
    s: new Spring(1, (v) => ((pos.current.s = v), paint())),
    o: new Spring(1, (v) => ((pos.current.o = v), paint())),
  })

  useLayoutEffect(paint, [source])

  const clear = (gest: Gesture | null) => {
    if (!gest) return
    clearTimeout(gest.timer)
    gest.el.classList.remove('pressed')
    g.current = null
  }

  const begin = (gest: Gesture, x: number, y: number) => {
    const r = gest.disc.getBoundingClientRect()
    clearTimeout(gest.timer) // мышью потащили раньше, чем сработало удержание-редактор
    gest.started = true
    gest.originX = r.left
    gest.originY = r.top
    gest.offX = gest.sx - r.left
    gest.offY = gest.sy - r.top
    gest.el.classList.remove('pressed')
    const sp = springs.current
    sp.x.set(x - gest.offX)
    sp.y.set(y - gest.offY)
    sp.o.set(1)
    sp.s.set(0.94)
    sp.s.to(1.15, { damping: 0.8, response: 0.3 })
    tracker.current.reset()
    setSource(gest.coin)
    haptic.drag()
  }

  const bind = (coin: Coin) => (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || g.current) return
    const el = e.currentTarget
    const gest: Gesture = {
      coin,
      el,
      disc: el.querySelector('.coin-disc') as HTMLElement,
      pointerId: e.pointerId,
      sx: e.clientX,
      sy: e.clientY,
      offX: 0,
      offY: 0,
      originX: 0,
      originY: 0,
      mouse: e.pointerType === 'mouse',
      started: false,
      over: null,
    }
    el.classList.add('pressed') // мгновенный отклик на нажатие
    if (!gest.mouse) gest.timer = setTimeout(() => g.current === gest && begin(gest, gest.sx, gest.sy), LONG_PRESS)
    else if (coin.kind === 'expense' && opts.current.onLongPress)
      gest.timer = setTimeout(() => {
        if (g.current !== gest) return
        gest.longPressed = true
        el.classList.remove('pressed')
        haptic.drag()
        opts.current.onLongPress?.(coin)
      }, EDIT_PRESS)
    g.current = gest
  }

  useEffect(() => {
    const sp = springs.current

    let pointer: { x: number; y: number } | null = null
    let frame: number | null = null
    let lastFrame: number | null = null
    const tabBar = document.querySelector('.tabbar')

    const targetAt = (gest: Gesture, x: number, y: number) => {
      const hit = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-coin-id]')
      const target = hit ? opts.current.map.get(hit.dataset.coinId!) : undefined
      return target && canFlow(gest.coin, target) ? target : undefined
    }

    const updateTarget = (gest: Gesture, x: number, y: number) => {
      const over = targetAt(gest, x, y)?.id ?? null
      if (over === gest.over) return
      gest.over = over
      setOverId(over)
      if (over) haptic.select()
    }

    const stopScroll = () => {
      if (frame !== null) cancelAnimationFrame(frame)
      frame = null
      pointer = null
      lastFrame = null
    }

    const autoScroll = (now: number) => {
      frame = null
      const gest = g.current
      if (!gest?.started || !gest.moved || !pointer) return
      const viewport = window.visualViewport
      const top = viewport?.offsetTop ?? 0
      const viewportBottom = top + (viewport?.height ?? window.innerHeight)
      // Начинаем прокрутку над фиксированной навигацией, не под ней.
      const bottom = Math.min(viewportBottom, tabBar?.getBoundingClientRect().top ?? viewportBottom)
      const edge = Math.min(SCROLL_EDGE, (bottom - top) / 3)
      const { x, y } = pointer
      if (edge <= 0 || y < top || y >= viewportBottom || x < 0 || x >= window.innerWidth) {
        lastFrame = null
        return
      }
      const ratio = y < top + edge
        ? -Math.min(1, (top + edge - y) / edge)
        : Math.max(0, Math.min(1, (y - bottom + edge) / edge))
      if (!ratio) {
        lastFrame = null
        return
      }
      const dt = lastFrame === null ? 16.7 : Math.min(now - lastFrame, 32)
      lastFrame = now
      const scrollY = window.scrollY
      // Instant deltas compose across frames, unlike CSS smooth scrolling.
      const step = Math.sign(ratio) * Math.max(1, SCROLL_SPEED * Math.abs(ratio) * dt / 1000)
      window.scrollBy({ top: step, behavior: 'instant' })
      updateTarget(gest, x, y) // монеты под пальцем меняются даже без pointermove
      if (window.scrollY !== scrollY) frame = requestAnimationFrame(autoScroll)
      else lastFrame = null
    }

    const move = (e: PointerEvent) => {
      const gest = g.current
      if (!gest || e.pointerId !== gest.pointerId) return
      if (!gest.started) {
        if (Math.hypot(e.clientX - gest.sx, e.clientY - gest.sy) < SLOP) return
        // палец поехал до удержания — это скролл; мышь после открытия редактора тоже не тащит
        if (gest.mouse && !gest.longPressed) begin(gest, e.clientX, e.clientY)
        else return clear(gest)
      }
      if (!gest.moved && Math.hypot(e.clientX - gest.sx, e.clientY - gest.sy) >= SLOP) gest.moved = true
      tracker.current.add(e.clientX, e.clientY)
      sp.x.set(e.clientX - gest.offX)
      sp.y.set(e.clientY - gest.offY)
      updateTarget(gest, e.clientX, e.clientY)
      if (gest.moved) {
        pointer = { x: e.clientX, y: e.clientY }
        if (frame === null) frame = requestAnimationFrame(autoScroll)
      }
    }

    const finish = (e: PointerEvent, cancelled: boolean) => {
      const gest = g.current
      if (!gest || e.pointerId !== gest.pointerId) return
      stopScroll()
      clear(gest)
      if (gest.longPressed) return
      if (!gest.started) {
        if (!cancelled) {
          haptic.tap()
          opts.current.onTap(gest.coin)
        }
        return
      }
      const v = tracker.current.get()
      const target = !cancelled && gest.moved ? targetAt(gest, e.clientX, e.clientY) : undefined
      setOverId(null)
      if (target) {
        // Монета «падает» в цель, лист открывается сразу — без ожидания анимации
        const disc = document.querySelector(`[data-coin-id="${target.id}"] .coin-disc`)
        const r = disc?.getBoundingClientRect()
        if (r) {
          sp.x.to(r.left, { response: 0.3, velocity: v.x })
          sp.y.to(r.top, { response: 0.3, velocity: v.y })
        }
        sp.s.to(0.5, { response: 0.3 })
        sp.o.to(0, { response: 0.3 }, () => setSource(null))
        haptic.success()
        opts.current.onDrop(gest.coin, target)
      } else {
        // Возврат на место с унаследованной скоростью; немного пружинит — жест нёс импульс
        const r = gest.disc.isConnected ? gest.disc.getBoundingClientRect() : null
        sp.x.to(r?.left ?? gest.originX, { damping: 0.8, response: 0.4, velocity: v.x })
        sp.y.to(r?.top ?? gest.originY, { damping: 0.8, response: 0.4, velocity: v.y }, () => setSource(null))
        sp.s.to(1, { damping: 1, response: 0.3 })
        if (!cancelled && !gest.moved && gest.coin.kind === 'expense') opts.current.onLongPress?.(gest.coin)
      }
    }

    const up = (e: PointerEvent) => finish(e, false)
    const cancel = (e: PointerEvent) => finish(e, true)
    // Во время перетаскивания нативный свайп не должен отменять жест: скроллом управляет autoScroll.
    const touchMove = (e: TouchEvent) => g.current?.started && e.cancelable && e.preventDefault()

    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', cancel)
    document.addEventListener('touchmove', touchMove, { passive: false })
    return () => {
      stopScroll()
      clear(g.current)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', cancel)
      document.removeEventListener('touchmove', touchMove)
      Object.values(sp).forEach((s) => s.stop())
    }
  }, [])

  const layer = source
    ? createPortal(
        <div ref={ghost} className="coin-ghost" aria-hidden="true">
          <CoinDisc coin={source} />
        </div>,
        document.body,
      )
    : null

  return { bind, source, overId, layer }
}
