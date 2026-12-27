import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { SelfEvolveService } from './service'
import type { ProbeCase } from './store'

/**
 * Node-side data API for the browser panel.
 *
 * One exact HTTP route `/api/self-evolve` on the host's `webServer` service
 * (handler style — the rc.6 and 0.2.2 WebRoute contract), same-origin fetch
 * from the client half. All operations reuse the existing service/Store
 * methods; the route owns zero new state.
 *
 * Payload: POST { op, params } → { ok, data | error }.
 */

interface WebServerRuntime {
  register(route: { kind: 'exact' | 'prefix'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> }): () => void
}

export function registerUiApi(ctx: Context, service: SelfEvolveService): () => void {
  const webServer = ctx.get('webServer') as WebServerRuntime | undefined
  if (!webServer) return () => {}
  return webServer.register({
    kind: 'exact',
    path: '/api/self-evolve',
    handler: async (req, res) => {
      let op = 'status'
      let params: Record<string, unknown> = {}
      try {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(chunk as Buffer)
        const text = Buffer.concat(chunks).toString('utf8')
        const parsed = JSON.parse(text || '{}') as { op?: string; params?: Record<string, unknown> }
        op = typeof parsed.op === 'string' ? parsed.op : 'status'
        params = parsed.params ?? {}
      } catch {}
      try {
        const data = await dispatch(op, params, service)
        send(res, 200, { ok: true, data })
      } catch (exc) {
        send(res, 500, { ok: false, error: (exc as Error).message })
      }
    },
  })
}

async function dispatch(
  op: string,
  params: Record<string, unknown>,
  service: SelfEvolveService,
): Promise<unknown> {
  switch (op) {
    case 'status':
      return service.status()
    case 'receipts':
      return (await service.store.receipts()).slice(-60).reverse()
    case 'versionDiff': {
      const { kind, name, from, to } = params as { kind: string; name: string; from?: number; to?: number }
      const ledger = await service.store.loadLedger()
      const entry = ledger.entries.find((e) => e.kind === kind && e.name === name)
      const current = entry?.version ?? 0
      const fromV = typeof from === 'number' ? from : Math.max(0, current - 1)
      const toV = typeof to === 'number' ? to : current
      const fromTree = fromV > 0 ? await service.store.readVersion(kind, name, fromV) : {}
      const toTree = toV > 0 ? await service.store.readVersion(kind, name, toV) : {}
      return { kind, name, from: fromV, to: toV, current, fromTree, toTree }
    }
    case 'library':
      return {
        kind: params.kind,
        index: await service.store.libraryIndex(String(params.kind ?? '')),
      }
    case 'rollback':
      return service.rollback(String(params.epoch ?? ''))
    case 'addProbe': {
      const probe = params.probe as ProbeCase
      return service.addProbe({
        id: probe.id ?? `probe-${Date.now().toString(36)}`,
        kind: probe.kind,
        task: probe.task,
        ...(probe.toolCalls ? { toolCalls: probe.toolCalls } : {}),
      })
    }
    case 'removeProbe':
      return { removed: await service.store.removeProbe(String(params.id ?? '')) }
    default:
      throw new Error(`unknown op ${JSON.stringify(op)}`)
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}
