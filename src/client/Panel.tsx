import { useCallback, useEffect, useMemo, useState } from 'react'

/**
 * SelfEvolvePanel — the self-contained evolution dashboard.
 *
 * Reads everything from the host route `/api/self-evolve` (POST {op,params})
 * with 30s polling. Zero DSH client imports beyond React; inline styles keep
 * the build free of CSS tooling.
 */

const API = '/api/self-evolve'

interface EvolveStatus {
  stateDir: string
  managedDir: string
  skillDirs: string[]
  assets: string[]
  ledger: { kind: string; name: string; version: number; adoptedAt: string; epoch: string }[]
  snapshots: string[]
  probes: { id: string; kind: string; task: string; toolCalls?: unknown; at: string }[]
  recentReceipts: { id: string; step: string; outcome: string; detail: string; at: string }[]
  consecutiveNoAdopt: number
  autoEvolve: {
    failures: Record<string, { count: number; lastAt: string; lastError: string }>
    lastAutoEpochAt: Record<string, string>
    day: { date: string; count: number }
    sessionEpochs: number
    policy: {
      enabled: boolean
      errorThreshold: number
      intervalMinutes: number
      cooldownMinutes: number
      absorb: string
      maxEpochsPerSession: number
      maxEpochsPerDay: number
    }
  }
}

interface Receipt {
  id: string
  epoch: string
  step: string
  at: string
  kind?: string
  name?: string
  outcome: string
  detail: string
}

interface DiffData {
  kind: string
  name: string
  from: number
  to: number
  current: number
  fromTree: Record<string, string>
  toTree: Record<string, string>
}

export function SelfEvolvePanel(props: { close?: () => void }): JSX.Element {
  void props
  const [status, setStatus] = useState<EvolveStatus | null>(null)
  const [receipts, setReceipts] = useState<Receipt[]>([])
  const [library, setLibrary] = useState<{ kind: string; index: string } | null>(null)
  const [diff, setDiff] = useState<DiffData | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [selected, setSelected] = useState('')
  const [fromV, setFromV] = useState(0)
  const [rollbackEpoch, setRollbackEpoch] = useState('')
  const [probeForm, setProbeForm] = useState({ id: '', kind: 'skill', task: '' })

  const call = useCallback(async <T,>(op: string, params?: Record<string, unknown>): Promise<T> => {
    const res = await fetch(API, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op, params }),
    })
    const body = (await res.json()) as { ok: boolean; data?: T; error?: string }
    if (!body.ok) throw new Error(body.error ?? 'request failed')
    return body.data as T
  }, [])

  const refresh = useCallback(async () => {
    try {
      const [st, rc] = await Promise.all([
        call<EvolveStatus>('status'),
        call<Receipt[]>('receipts'),
      ])
      setStatus(st)
      setReceipts(rc)
      setError('')
    } catch (exc) {
      setError((exc as Error).message)
    }
  }, [call])

  useEffect(() => {
    void refresh()
    const timer = setInterval(() => void refresh(), 30_000)
    return () => clearInterval(timer)
  }, [refresh])

  useEffect(() => {
    if (!selected) {
      setDiff(null)
      return
    }
    const [kind, name] = selected.split(':', 2) as [string, string]
    void call<DiffData>('versionDiff', { kind, name, from: fromV })
      .then(setDiff)
      .catch((exc: Error) => setError(exc.message))
  }, [selected, fromV, call])

  const entry = useMemo(() => {
    if (!selected || !status) return null
    const [kind, name] = selected.split(':', 2)
    return status.ledger.find((e) => e.kind === kind && e.name === name) ?? null
  }, [selected, status])

  const selectedKey = (e: { kind: string; name: string }) => `${e.kind}:${e.name}`

  const loadLibrary = async (kind: string) => {
    try {
      setLibrary(await call<{ kind: string; index: string }>('library', { kind }))
    } catch (exc) {
      setError((exc as Error).message)
    }
  }

  const doRollback = async () => {
    if (!rollbackEpoch) return
    if (!window.confirm(`回滚到快照 ${rollbackEpoch}？运行时注册与文件将恢复。`)) return
    try {
      const out = await call<{ notes: string[] }>('rollback', { epoch: rollbackEpoch })
      setNotice(`已回滚：${out.notes.join('; ').slice(0, 300)}`)
      setRollbackEpoch('')
      await refresh()
    } catch (exc) {
      setError((exc as Error).message)
    }
  }

  const addProbe = async () => {
    if (!probeForm.task.trim()) return
    try {
      await call('addProbe', {
        probe: { id: probeForm.id || undefined, kind: probeForm.kind, task: probeForm.task },
      })
      setProbeForm({ id: '', kind: probeForm.kind, task: '' })
      setNotice('探针已添加')
      await refresh()
    } catch (exc) {
      setError((exc as Error).message)
    }
  }

  const removeProbe = async (id: string) => {
    if (!window.confirm(`删除探针 ${id}？`)) return
    try {
      await call('removeProbe', { id })
      await refresh()
    } catch (exc) {
      setError((exc as Error).message)
    }
  }

  if (!status) {
    return (
      <div style={styles.box}>
        <h2 style={styles.h2}>Self Evolution</h2>
        {error ? <p style={styles.error}>{error}</p> : <p>加载中…（数据来自 {API}）</p>}
      </div>
    )
  }

  const failures = Object.entries(status.autoEvolve.failures)
  const assets = status.ledger.map(selectedKey)
  const availableAssets = [...new Set([...assets])].sort()

  return (
    <div style={styles.box}>
      <div style={styles.headerRow}>
        <h2 style={styles.h2}>Self Evolution</h2>
        <button style={styles.btn} onClick={() => void refresh()}>刷新</button>
      </div>
      {error && <p style={styles.error}>{error}</p>}
      {notice && <p style={styles.notice}>{notice}</p>}

      <section style={styles.section}>
        <h3 style={styles.h3}>自动进化</h3>
        <p style={styles.muted}>
          {status.autoEvolve.policy.enabled ? '已启用' : '已关闭'}
          {status.autoEvolve.policy.intervalMinutes > 0
            ? ` · 定时 ${status.autoEvolve.policy.intervalMinutes}min`
            : ''}
          {' '}· 阈值 {status.autoEvolve.policy.errorThreshold} · 吸收 {status.autoEvolve.policy.absorb}
          {' '}· 预算 {status.autoEvolve.sessionEpochs}/{status.autoEvolve.policy.maxEpochsPerSession}（会话）
          {' '}{status.autoEvolve.day.count}/{status.autoEvolve.policy.maxEpochsPerDay}（今日）
        </p>
        {failures.length ? (
          <table style={styles.table}>
            <tbody>
              {failures.map(([key, f]) => (
                <tr key={key}>
                  <td style={styles.td}>{key}</td>
                  <td style={styles.td}>{f.count} 次失败</td>
                  <td style={styles.tdMuted}>{f.lastError.slice(0, 120)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p style={styles.muted}>暂无失败记录</p>
        )}
      </section>

      <section style={styles.section}>
        <h3 style={styles.h3}>版本时间线</h3>
        {availableAssets.length ? (
          <ul style={styles.list}>
            {availableAssets.map((key) => {
              const e = status.ledger.find((x) => selectedKey(x) === key)
              return (
                <li key={key} style={styles.row}>
                  <button
                    style={{ ...styles.link, fontWeight: selected === key ? 700 : 400 }}
                    onClick={() => {
                      setSelected(key)
                      setFromV(Math.max(0, (e?.version ?? 1) - 1))
                    }}
                  >
                    {key} · v{e?.version ?? 0}
                  </button>
                  <span style={styles.muted}>
                    {e ? new Date(e.adoptedAt).toLocaleString() : '未采纳'}
                  </span>
                </li>
              )
            })}
          </ul>
        ) : (
          <p style={styles.muted}>尚无已采纳资产（跑一轮 evolve_epoch 后出现）</p>
        )}
      </section>

      {diff && entry && (
        <section style={styles.section}>
          <h3 style={styles.h3}>Diff：{diff.kind}:{diff.name}</h3>
          <p style={styles.muted}>
            v{diff.from} → v{diff.to}（当前 v{diff.current}）
          </p>
          <DiffView from={diff.fromTree} to={diff.toTree} />
        </section>
      )}

      <section style={styles.section}>
        <h3 style={styles.h3}>回执链（最近 {receipts.length} 条）</h3>
        <ul style={styles.list}>
          {receipts.slice(0, 30).map((r) => (
            <li key={r.id} style={styles.row}>
              <details style={styles.details}>
                <summary style={styles.summary}>
                  [{r.step}] {r.kind ? `${r.kind}:${r.name}` : ''} → {r.outcome}
                  <span style={styles.muted}> {new Date(r.at).toLocaleString()}</span>
                </summary>
                <pre style={styles.pre}>{r.detail.slice(0, 2000)}</pre>
              </details>
            </li>
          ))}
        </ul>
      </section>

      <section style={styles.section}>
        <h3 style={styles.h3}>经验库</h3>
        <div style={styles.row}>
          {['skill', 'tool', 'agent', 'prompt', ...status.assets.filter((k) => !['skill', 'tool', 'agent', 'prompt'].includes(k))]
            .slice(0, 8)
            .map((kind) => (
              <button key={kind} style={styles.btn} onClick={() => void loadLibrary(kind)}>
                {kind}
              </button>
            ))}
        </div>
        {library && <pre style={styles.pre}>{library.index || '（空）'}</pre>}
      </section>

      <section style={styles.section}>
        <h3 style={styles.h3}>探针用例（{status.probes.length}）</h3>
        <div style={styles.row}>
          <select
            style={styles.input}
            value={probeForm.kind}
            onChange={(e) => setProbeForm({ ...probeForm, kind: e.target.value })}
          >
            {status.assets.map((k) => (
              <option key={k} value={k}>{k}</option>
            ))}
          </select>
          <input
            style={styles.input}
            placeholder="探针 id（可空）"
            value={probeForm.id}
            onChange={(e) => setProbeForm({ ...probeForm, id: e.target.value })}
          />
          <input
            style={{ ...styles.input, flex: 2 }}
            placeholder="任务描述（描述工作本身，不要描述评分）"
            value={probeForm.task}
            onChange={(e) => setProbeForm({ ...probeForm, task: e.target.value })}
          />
          <button style={styles.btn} onClick={() => void addProbe()}>添加</button>
        </div>
        <ul style={styles.list}>
          {status.probes.map((p) => (
            <li key={p.id} style={styles.row}>
              <span style={styles.muted}>{p.kind}</span> {p.id}
              <span style={styles.muted}> {p.task.slice(0, 80)}</span>
              <button style={styles.btnDanger} onClick={() => void removeProbe(p.id)}>删除</button>
            </li>
          ))}
        </ul>
      </section>

      <section style={styles.section}>
        <h3 style={styles.h3}>回滚（Lifeline）</h3>
        <div style={styles.row}>
          <select
            style={styles.input}
            value={rollbackEpoch}
            onChange={(e) => setRollbackEpoch(e.target.value)}
          >
            <option value="">选择快照…</option>
            {[...status.snapshots].reverse().map((s) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
          <button style={styles.btnDanger} disabled={!rollbackEpoch} onClick={() => void doRollback()}>
            回滚
          </button>
        </div>
      </section>

      <p style={styles.muted}>
        状态目录 {status.stateDir} · 连续无采纳 {status.consecutiveNoAdopt} 轮
      </p>
    </div>
  )
}

/** Simple line-level diff: common prefix/suffix trimmed; middle shown as -/+ . */
function DiffView({ from, to }: { from: Record<string, string>; to: Record<string, string> }): JSX.Element {
  const files = [...new Set([...Object.keys(from), ...Object.keys(to)])].sort()
  if (!files.length) return <p style={styles.muted}>（无内容）</p>
  return (
    <div>
      {files.map((rel) => {
        const a = (from[rel] ?? '').split('\n')
        const b = (to[rel] ?? '').split('\n')
        let start = 0
        while (start < a.length && start < b.length && a[start] === b[start]) start++
        let endA = a.length
        let endB = b.length
        while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
          endA--
          endB--
        }
        const removed = a.slice(start, endA)
        const added = b.slice(start, endB)
        if (!removed.length && !added.length) {
          return (
            <div key={rel}>
              <p style={styles.muted}>{rel}（无变化）</p>
            </div>
          )
        }
        return (
          <div key={rel}>
            <p style={styles.bold}>{rel}</p>
            <pre style={styles.pre}>
              {removed.map((l, i) => `- ${l}`).join('\n')}
              {removed.length && added.length ? '\n' : ''}
              {added.map((l, i) => `+ ${l}`).join('\n')}
            </pre>
          </div>
        )
      })}
    </div>
  )
}

const styles = {
  box: { padding: 16, maxWidth: 860, fontFamily: 'system-ui, sans-serif' } as const,
  headerRow: { display: 'flex', alignItems: 'center', gap: 12 } as const,
  h2: { margin: 0, fontSize: 20 } as const,
  h3: { margin: '12px 0 6px', fontSize: 15, opacity: 0.85 } as const,
  section: { marginBottom: 16 } as const,
  muted: { opacity: 0.6, fontSize: 12, margin: '2px 0' } as const,
  bold: { fontWeight: 600, margin: '4px 0' } as const,
  error: { color: '#d44', fontSize: 13 } as const,
  notice: { color: '#4a4', fontSize: 13 } as const,
  list: { listStyle: 'none', padding: 0, margin: 0 } as const,
  row: { display: 'flex', gap: 8, alignItems: 'center', padding: '3px 0', flexWrap: 'wrap' } as const,
  table: { borderCollapse: 'collapse' as const, fontSize: 12 },
  td: { padding: '2px 12px 2px 0' } as const,
  tdMuted: { padding: '2px 0', opacity: 0.6, fontSize: 11 } as const,
  details: { width: '100%' } as const,
  summary: { cursor: 'pointer', fontSize: 12 } as const,
  pre: {
    whiteSpace: 'pre-wrap' as const,
    fontSize: 11,
    background: 'rgba(128,128,128,0.08)',
    padding: 8,
    borderRadius: 6,
    maxHeight: 320,
    overflow: 'auto' as const,
  },
  btn: {
    padding: '4px 12px',
    borderRadius: 6,
    border: '1px solid rgba(128,128,128,0.4)',
    background: 'transparent',
    cursor: 'pointer',
    fontSize: 12,
  } as const,
  btnDanger: {
    padding: '4px 12px',
    borderRadius: 6,
    border: '1px solid rgba(200,60,60,0.5)',
    color: '#c44',
    background: 'transparent',
    cursor: 'pointer',
    fontSize: 12,
  } as const,
  link: {
    background: 'none',
    border: 'none',
    cursor: 'pointer',
    fontSize: 13,
    padding: 0,
  } as const,
  input: {
    padding: '4px 8px',
    borderRadius: 6,
    border: '1px solid rgba(128,128,128,0.4)',
    fontSize: 12,
    background: 'transparent',
  } as const,
}
