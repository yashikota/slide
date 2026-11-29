import type { NavOperations, ShortcutOptions } from '@slidev/types'
import { onScopeDispose, watch } from 'vue'

const configured = new WeakSet<ShortcutOptions>()

export default function configureArrowNavigation(nav: NavOperations, shortcuts: ShortcutOptions[]): ShortcutOptions[] {
  return shortcuts.map((shortcut) => {
    const turn = shortcut.name === 'next_right' ? nav.nextSlide
      : shortcut.name === 'prev_left' ? nav.prevSlide
      : undefined
    if (!turn || !shortcut.fn || typeof shortcut.key === 'string' || configured.has(shortcut))
      return shortcut

    const step = shortcut.fn
    const held = shortcut.key
    let timer: ReturnType<typeof setTimeout> | undefined
    let generation = 0

    function stop() {
      generation++
      clearTimeout(timer)
    }

    watch(held, pressed => { if (!pressed) stop() }, { flush: 'sync' })
    onScopeDispose(stop)

    async function repeat(press: number) {
      if (press !== generation || !held.value)
        return
      await turn()
      if (press === generation && held.value)
        timer = setTimeout(() => void repeat(press), 95)
    }

    const binding = {
      ...shortcut,
      autoRepeat: false,
      async fn() {
        stop()
        const press = generation
        await step()
        if (press === generation && held.value)
          timer = setTimeout(() => void repeat(press), 250)
      },
    }
    configured.add(binding)
    return binding
  })
}
