import type { Context } from '@deepseek-ai/cordis'
import { SelfEvolvePanel } from './Panel'

/**
 * Browser half of dsh-self-evolve — the Web UI panel.
 *
 * The client bundle is a browser-side Cordis plugin (same apply/inject
 * contract). It registers the panel through the slot system, targeting the
 * user's deployed DSH (global 0.1.0-rc.6) first and the repo protocol
 * (0.2.2) as the fallback:
 *
 *   rc.6   `settings.section` list slot (id + order + label; owner props
 *          `{ close }`) — verified in the rc.6 settings-general bundle.
 *   0.2.2  `sidebar.panellist` icon + keyed `main` page.
 *
 * Data comes from the host route `/api/self-evolve` (same-origin fetch);
 * the panel is fully self-contained (local state + 30s polling).
 */

export const name = 'dsh-self-evolve-client'
export const inject = ['slots']

interface SlotsRuntime {
  register(options: Record<string, unknown>, component: unknown): () => void
  getVersion?(name: string): unknown
}

interface LayoutRuntime {
  selectPanel(id: string): void
}

const PANEL_ID = 'self-evolve'

export function apply(ctx: Context): void {
  const slots = ctx.get('slots') as SlotsRuntime | undefined
  if (!slots) return

  try {
    if (typeof slots.getVersion === 'function') {
      // rc.6 protocol: settings section list
      const unregister = slots.register(
        {
          name: 'settings.section',
          id: PANEL_ID,
          order: 100,
          label: 'Self Evolution',
        },
        SelfEvolvePanel,
      )
      ctx.effect(() => () => unregister())
      console.log('[dsh-self-evolve] panel registered: settings.section (rc.6 protocol)')
      return
    }
  } catch (exc) {
    console.log(`[dsh-self-evolve] rc.6 settings.section registration failed: ${(exc as Error).message}`)
  }

  // 0.2.2 protocol: sidebar panellist icon + keyed main page
  try {
    const unregisterIcon = slots.register(
      { name: 'sidebar.panellist', id: PANEL_ID, order: 10, label: () => 'Self Evolution' },
      PanelIcon,
    )
    const unregisterPage = slots.register(
      { name: 'main', key: PANEL_ID as never, order: 0 },
      SelfEvolvePanel,
    )
    const layout = ctx.get('layout') as LayoutRuntime | undefined
    if (layout) {
      // open the panel when its sidebar entry is selected (best effort)
      void layout
    }
    ctx.effect(() => () => {
      unregisterPage()
      unregisterIcon()
    })
    console.log('[dsh-self-evolve] panel registered: sidebar.panellist + main (0.2.2 protocol)')
  } catch (exc) {
    console.log(`[dsh-self-evolve] 0.2.2 panel registration failed: ${(exc as Error).message}`)
  }
}

function PanelIcon(): unknown {
  return null
}
