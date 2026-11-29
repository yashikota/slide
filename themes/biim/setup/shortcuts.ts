import type { NavOperations, ShortcutOptions } from '@slidev/types'
import configureArrowNavigation from './arrow-navigation'

export default (nav: NavOperations, base: ShortcutOptions[]): ShortcutOptions[] => [
  ...configureArrowNavigation(nav, base),
  { name: 'first_page', key: 'home', fn: () => nav.goFirst() },
]
