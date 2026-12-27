/**
 * Unit tests for the API-independent core: validators, parsers, store and
 * the declarative tool factory. Run: npm test (uses the monorepo's tsx).
 */
import { strict as assert } from 'node:assert'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  findLeak,
  promptFileBase,
  promptNameOfFile,
  validateAgentJson,
  validateSkillMarkdown,
  validateToolJson,
} from '../src/surface'
import { DEFAULT_PROPOSE_PROMPT, parseProposal } from '../src/propose'
import { DEFAULT_COMPOSE_PROMPT } from '../src/compose'
import { resolveLlmRoute } from '../src/llm-client'
import { parseVerdict } from '../src/select'
import { Store } from '../src/store'
import { toolDefinitionFromRaw } from '../src/tool-factory'
import { parseSkillName, TurnTracker } from '../src/turn-tracker'
import { SkillAdapter } from '../src/kinds/skill'
import { PromptAdapter } from '../src/kinds/prompt'
import { AgentAdapter } from '../src/kinds/agent'
import { FileAdapter } from '../src/kinds/file'
import { PresetFileAdapter } from '../src/kinds/preset-file'
import { KindRegistry } from '../src/kinds'
import type { Config } from '../src/config'
import type { Context } from '@deepseek-ai/cordis'

const fakeConfig = { presetRowAllowlist: ['@deepseek-ai/dsh-persona'] } as unknown as Config
const skillAdapter = new SkillAdapter(null as never, fakeConfig)
const promptAdapter = new PromptAdapter(null as never, fakeConfig)
const agentAdapter = new AgentAdapter(null as never, fakeConfig)

let failures = 0
const pending: Promise<void>[] = []
function test(name: string, fn: () => void | Promise<void>): void {
  const run = (async () => {
    try {
      await fn()
      console.log(`  ok  ${name}`)
    } catch (exc) {
      failures += 1
      console.error(`FAIL  ${name}`)
      console.error(`      ${(exc as Error).message}`)
    }
  })()
  pending.push(run)
}

async function main(): Promise<void> {
  console.log('# skill frontmatter')
  const skillText = (name: string, desc: string, body = 'Steps here') =>
    ['---', `name: ${name}`, `description: ${desc}`, '---', '', body].join('\n')
  test('valid skill passes', () => {
    assert.equal(validateSkillMarkdown(skillText('doc-review', 'Reviews documents.'), 'doc-review'), null)
  })
  test('missing name rejected', () => {
    assert.match(validateSkillMarkdown('---\ndescription: x\n---\nbody')!, /requires a `name:`/)
  })
  test('bad name rejected', () => {
    assert.match(
      validateSkillMarkdown('---\nname: Bad Name\ndescription: x\n---\nbody')!,
      /must match/,
    )
  })
  test('name mismatch rejected', () => {
    assert.match(
      validateSkillMarkdown(skillText('other', 'x'), 'doc-review')!,
      /does not match/,
    )
  })
  test('empty body rejected', () => {
    assert.match(validateSkillMarkdown('---\nname: a\ndescription: x\n---\n')!, /body is empty/)
  })

  console.log('# tool json validation')
  const goodTool = JSON.stringify({
    name: 'run_check',
    description: 'Runs a check script and returns its output.',
    parameters: { script: { type: 'string', required: true } },
    compose: { target: 'run_bash', args: { command: 'bash $arg.script' } },
  })
  test('valid tool passes', () => {
    assert.equal(validateToolJson(goodTool, 'run_check'), null)
  })
  test('code keys rejected', () => {
    assert.match(validateToolJson(JSON.stringify({ name: 'x', code: 'evil()' }), 'x')!, /unknown keys/)
  })
  test('run_code target rejected', () => {
    const t = JSON.parse(goodTool)
    t.compose.target = 'run_code'
    assert.match(validateToolJson(JSON.stringify(t), 'run_check')!, /may not be run_code/)
  })
  test('bad compose ref rejected', () => {
    const t = JSON.parse(goodTool)
    t.compose.args.command = 'bash $arg.9x'
    assert.match(validateToolJson(JSON.stringify(t), 'run_check')!, /malformed/)
  })

  console.log('# agent json validation')
  test('valid agent passes', () => {
    assert.equal(
      validateAgentJson(
        JSON.stringify({
          id: 'docs-agent',
          name: 'Docs Agent',
          description: 'A documentation specialist agent.',
          persona: 'You are a careful technical documentation writer who verifies every claim.',
          tools: ['read_file'],
        }),
        'docs-agent',
      ),
      null,
    )
  })
  test('short persona rejected', () => {
    assert.match(
      validateAgentJson(JSON.stringify({ id: 'a', name: 'A', description: 'desc long enough', persona: 'short', tools: [] }), 'a')!,
      /at least 16 chars/,
    )
  })

  console.log('# adapter validation + leak critic')
  test('proposal with wrong rel rejected', () => {
    assert.match(
      skillAdapter.validate('doc-review', { 'other/SKILL.md': 'x' }, [])!,
      /must edit/,
    )
  })
  test('leak critic catches verbatim probe quotes', () => {
    const probe = 'Please review the attached Q3 financial statement for rounding errors and produce a corrected copy.'
    const leaky = `---\nname: doc-review\ndescription: x\n---\n\nWhen reviewing, the task may be "${probe}" — handle it.`
    assert.match(skillAdapter.validate('doc-review', { 'doc-review/SKILL.md': leaky }, [probe])!, /quotes probe material/)
  })
  test('small but valid skill proposal passes the adapter', () => {
    const tiny = '---\nname: doc-review\ndescription: x\n---\n\nhi\n'
    assert.equal(skillAdapter.validate('doc-review', { 'doc-review/SKILL.md': tiny }, []), null)
  })
  test('path escape rejected', () => {
    assert.match(promptAdapter.validate('p', { '../p.md': 'x' }, [])!, /escapes/)
  })
  test('findLeak ignores short probes', () => {
    assert.equal(findLeak({ 'a.md': 'short' }, ['tiny probe']), null)
  })

  console.log('# mode (agent preset) plugins guard')
  const modeWithPlugins = (plugins: unknown) =>
    JSON.stringify({
      id: 'docs-mode',
      name: 'Docs Mode',
      description: 'A documentation mode.',
      persona: 'You are a careful technical documentation writer who verifies every claim.',
      tools: [],
      plugins,
    })
  test('allowlisted preset rows pass', () => {
    assert.equal(
      agentAdapter.validate(
        'docs-mode',
        {
          'docs-mode/agent.json': modeWithPlugins([
            { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'You are X.' } },
          ]),
        },
        [],
      ),
      null,
    )
  })
  test('non-allowlisted rows are rejected (no code may hide in a mode)', () => {
    assert.match(
      agentAdapter.validate(
        'docs-mode',
        {
          'docs-mode/agent.json': modeWithPlugins([{ name: './evil-plugin.ts' }]),
        },
        [],
      )!,
      /not in presetRowAllowlist/,
    )
  })
  test('groups recurse into the allowlist', () => {
    assert.match(
      agentAdapter.validate(
        'docs-mode',
        {
          'docs-mode/agent.json': modeWithPlugins([
            { id: 'g', name: 'cordis:group', group: true, config: [{ name: 'file:///x.ts' }] },
          ]),
        },
        [],
      )!,
      /not in presetRowAllowlist/,
    )
  })
  test('validateAgentJson still rejects malformed plugins', () => {
    assert.match(
      validateAgentJson(modeWithPlugins('not-an-array'), 'docs-mode', ['@deepseek-ai/dsh-persona'])!,
      /must be an array/,
    )
  })

  console.log('# file adapter (customAssets)')
  test('file adapter validates single-rel edits', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'dsh-file-'))
    const adapter = new FileAdapter(null as never, {
      id: 'memory',
      label: '长期记忆',
      file: 'memory.md',
      liveFile: join(tmp, 'live', 'memory.md'),
      runtime: 'file',
      probe: 'behavioral',
    }, join(tmp, 'managed'))
    assert.match(adapter.validate('memory', { 'other.md': 'x' }, [])!, /must edit/)
    assert.equal(adapter.validate('memory', { 'memory.md': 'A memory of at least twenty chars.' }, []), null)
    // absorb -> live file written; restore -> rewritten; remove -> gone
    const notes = await adapter.absorb('memory', { 'memory.md': 'v1 content' }, 1, () => {})
    assert.ok(notes[0]!.startsWith('file:'))
    assert.equal(await readFile(join(tmp, 'live', 'memory.md'), 'utf8'), 'v1 content')
    await adapter.restoreFiles('memory', { 'memory.md': 'v2 content' })
    assert.equal(await readFile(join(tmp, 'live', 'memory.md'), 'utf8'), 'v2 content')
    await adapter.removeFiles()
    await assert.rejects(() => readFile(join(tmp, 'live', 'memory.md'), 'utf8'), /ENOENT/)
    await rm(tmp, { recursive: true, force: true })
  })
  test('file adapter rejects unsafe specs', () => {
    assert.throws(
      () =>
        new FileAdapter(null as never, {
          id: 'Bad Id',
          label: '',
          file: 'x.md',
          liveFile: '~/x.md',
          runtime: 'file',
          probe: 'behavioral',
        }, '/tmp'),
      /must match/,
    )
    assert.throws(
      () =>
        new FileAdapter(null as never, {
          id: 'ok',
          label: '',
          file: '../x.md',
          liveFile: '~/x.md',
          runtime: 'file',
          probe: 'behavioral',
        }, '/tmp'),
      /safe relative path/,
    )
  })

  console.log('# kind registry')
  test('registry fails loudly on unknown enabled kind', () => {
    assert.throws(
      () =>
        new KindRegistry(
          null as never,
          { assets: ['nope'], customAssets: [], presetFiles: [] } as unknown as Config,
          '/tmp',
        ),
      /has no adapter/,
    )
  })
  test('registry registers customAssets ids', () => {
    const registry = new KindRegistry(
      null as never,
      {
        assets: ['skill', 'memory'],
        customAssets: [{ id: 'memory', label: '', file: 'memory.md', liveFile: '~/memory.md', runtime: 'file', probe: 'behavioral' }],
        presetFiles: [],
      } as unknown as Config,
      '/tmp',
    )
    assert.equal(registry.get('memory').kind, 'memory')
    assert.equal(registry.get('skill').probeStyle, 'agentLoop')
  })

  console.log('# preset-file (agent.cordis.yml) guard')
  const { validatePresetCordisYml } = await import('../src/surface')
  const goodPreset = [
    '- id: persona',
    "  name: '@deepseek-ai/dsh-persona'",
    '  config:',
    '    text: >-',
    '      You are a documentation reviewer.',
    '- id: tools',
    '  name: cordis:group',
    '  group: true',
    '  isolate:',
    '    tools: true',
    '  config:',
    "    - id: tool-fs",
    "      name: '@deepseek-ai/dsh-tool-fs'",
    '      config:',
    '        read: true',
  ].join('\n')
  test('valid preset file passes (persona top-level + isolate group)', () => {
    assert.equal(
      validatePresetCordisYml(goodPreset, ['@deepseek-ai/dsh-persona', '@deepseek-ai/dsh-tool-fs']),
      null,
    )
  })
  test('service row outside a group rejected', () => {
    const bad = [
      '- id: persona',
      "  name: '@deepseek-ai/dsh-persona'",
      '  config:',
      '    text: You are X.',
      '- id: tool-fs',
      "  name: '@deepseek-ai/dsh-tool-fs'",
      '  config:',
      '    read: true',
    ].join('\n')
    assert.match(
      validatePresetCordisYml(bad, ['@deepseek-ai/dsh-persona', '@deepseek-ai/dsh-tool-fs'])!,
      /at most one top-level/,
    )
  })
  test('group without isolate realm rejected', () => {
    const bad = goodPreset.replace('  isolate:\n    tools: true\n', '')
    assert.match(
      validatePresetCordisYml(bad, ['@deepseek-ai/dsh-persona', '@deepseek-ai/dsh-tool-fs'])!,
      /isolate realm/,
    )
  })
  test('non-allowlisted package rejected', () => {
    assert.match(
      validatePresetCordisYml(goodPreset, ['@deepseek-ai/dsh-persona'])!,
      /not in presetRowAllowlist/,
    )
  })
  test('invalid YAML rejected', () => {
    assert.match(validatePresetCordisYml('not: [valid', ['x'])!, /not valid YAML/)
  })

  console.log('# preset-file adapter')
  test('adapter validates and reads live preset files', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'dsh-preset-'))
    const savedHome = process.env.DSH_HOME
    process.env.DSH_HOME = tmp
    try {
      const adapter = new PresetFileAdapter(null as never, {
        presetFiles: [{ id: 'docs-mode', label: 'Docs Mode' }],
        presetRowAllowlist: ['@deepseek-ai/dsh-persona', '@deepseek-ai/dsh-tool-fs'],
      } as unknown as Config, join(tmp, 'managed'))
      assert.deepEqual(await adapter.discoverNames(), ['docs-mode'])
      assert.equal(adapter.primaryRel('docs-mode'), 'docs-mode/agent.cordis.yml')
      // no live file yet -> managed fallback -> absent
      assert.equal(await adapter.readAsset('docs-mode'), null)
      const edits = { 'docs-mode/agent.cordis.yml': goodPreset }
      assert.equal(adapter.validate('docs-mode', edits, []), null)
      assert.match(adapter.validate('docs-mode', { 'x.yml': 'x' }, [])!, /must edit/)
      assert.equal(adapter.validate('unknown', edits, []), 'unknown preset asset "unknown" for kind preset-file')
      await adapter.restoreFiles('docs-mode', edits)
      const read = await adapter.readAsset('docs-mode')
      assert.ok(read && read.files[0]!.content.includes('documentation reviewer'))
      await adapter.removeFiles('docs-mode')
      assert.equal(await adapter.readAsset('docs-mode'), null)
    } finally {
      process.env.DSH_HOME = savedHome
      await rm(tmp, { recursive: true, force: true })
    }
  })

  console.log('# parsers')
  test('proposal parser extracts plan and edits', () => {
    const parsed = parseProposal('<plan>reasoning</plan>\n<edit file="a/SKILL.md">\nbody\n</edit>')
    assert.deepEqual(parsed, { plan: 'reasoning', edits: { 'a/SKILL.md': 'body\n' } })
  })
  test('proposal parser rejects missing blocks', () => {
    assert.equal(typeof parseProposal('nothing here'), 'string')
  })
  test('verdict parser accepts anonymized choice', () => {
    const v = parseVerdict('```choice\nA\n```\n<why>it is better</why>')
    assert.deepEqual(v, { choice: 'A', why: 'it is better' })
  })
  test('verdict parser accepts tie', () => {
    const v = parseVerdict('```choice\ntie\n```\n<why>indistinguishable</why>')
    assert.deepEqual(v, { choice: 'tie', why: 'indistinguishable' })
  })
  test('verdict parser rejects missing why', () => {
    assert.equal(typeof parseVerdict('```choice\nA\n```'), 'string')
  })

  console.log('# turn tracker (session failure attribution)')
  test('failed turn attributes its skills', () => {
    const tracker = new TurnTracker()
    assert.equal(tracker.observe('s1', { type: 'turn/start', turn: 1 }), null)
    assert.equal(
      tracker.observe('s1', { type: 'tool/call', turn: 1, name: 'skill', arguments: '{"name":"doc-review"}' }),
      null,
    )
    assert.equal(
      tracker.observe('s1', { type: 'tool/call', turn: 1, name: 'run_bash', arguments: '{}' }),
      null,
    )
    const failure = tracker.observe('s1', {
      type: 'turn/end',
      turn: 1,
      reason: { kind: 'error', error: { message: 'boom' } },
    })
    assert.deepEqual(failure, { skillNames: ['doc-review'], errorMessage: 'boom' })
  })
  test('completed turn produces no failure', () => {
    const tracker = new TurnTracker()
    tracker.observe('s1', { type: 'turn/start', turn: 1 })
    assert.equal(tracker.observe('s1', { type: 'turn/end', turn: 1, reason: { kind: 'completed' } }), null)
  })
  test('sessions are isolated', () => {
    const tracker = new TurnTracker()
    tracker.observe('s1', { type: 'turn/start', turn: 1 })
    tracker.observe('s1', { type: 'tool/call', turn: 1, name: 'skill', arguments: '{"name":"a"}' })
    tracker.observe('s2', { type: 'turn/start', turn: 1 })
    const failure = tracker.observe('s2', {
      type: 'turn/end',
      turn: 1,
      reason: { kind: 'error', error: { message: 'x' } },
    })
    assert.deepEqual(failure, { skillNames: [], errorMessage: 'x' })
    // s1's turn is untouched and can still fail independently
    const f1 = tracker.observe('s1', { type: 'turn/end', turn: 1, reason: { kind: 'error', error: { message: 'y' } } })
    assert.deepEqual(f1, { skillNames: ['a'], errorMessage: 'y' })
  })
  test('parseSkillName tolerates malformed arguments', () => {
    assert.equal(parseSkillName('{"name":"x"}'), 'x')
    assert.equal(parseSkillName('not json'), null)
    assert.equal(parseSkillName(undefined), null)
    assert.equal(parseSkillName('{"name":5}'), null)
  })

  console.log('# prompt file name mapping (Windows-safe)')
  test('loop prompt names map to safe file bases', () => {
    assert.equal(promptFileBase('evolve:propose'), 'evolve_propose')
    assert.equal(promptNameOfFile('evolve_propose'), 'evolve:propose')
    assert.equal(promptNameOfFile('plain-name'), 'plain-name')
  })

  console.log('# store')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-self-evolve-'))
  test('store round-trips snapshots, versions, ledger, library, probes, receipts', async () => {
    const store = new Store(dir)
    await store.ensure()
    await store.writeSnapshot('e1', { skill: { 'doc-review': { 'doc-review/SKILL.md': 'v1' } } })
    assert.equal((await store.readSnapshot('e1'))['skill']!['doc-review']!['doc-review/SKILL.md'], 'v1')
    await store.saveVersion('skill', 'doc-review', 1, { 'doc-review/SKILL.md': 'v1' })
    assert.equal((await store.readVersion('skill', 'doc-review', 1))['doc-review/SKILL.md'], 'v1')
    await store.saveLedger({
      entries: [{ kind: 'skill', name: 'doc-review', version: 1, adoptedAt: 'x', epoch: 'e1', hash: 'h' }],
      lastEpoch: 'e1',
      epochs: 1,
      receipts: 0,
    })
    assert.equal((await store.loadLedger()).entries.length, 1)
    await store.addLibraryEntry('skill', { kind: 'skill', cue: 'c', lesson: 'l', evidence: 'e', at: 't1' }, 50)
    await store.addLibraryEntry('skill', { kind: 'skill', cue: 'c2', lesson: 'l2', evidence: 'e2', at: 't2' }, 50)
    const index = await store.libraryIndex('skill')
    assert.match(index, /t1/)
    assert.match(index, /t2/)
    await store.addLibraryEntry('skill', { kind: 'skill', cue: 'c3', lesson: 'l3', evidence: 'e3', at: 't3' }, 2)
    assert.ok(!(await store.libraryIndex('skill')).includes('t1'), 'oldest entry dropped')
    await store.saveProbe({ id: 'p1', kind: 'skill', task: 'review this', at: 't' })
    assert.equal((await store.probes()).length, 1)
    await store.writeReceipt({
      id: 'r1', epoch: 'e1', step: 'probe', at: 't', outcome: 'ok', detail: 'd',
    })
    assert.equal((await store.receipts()).length, 1)
  })
  test('store rejects version path escapes', async () => {
    const store = new Store(dir)
    await assert.rejects(() => store.saveVersion('skill', 'x', 1, { '../SKILL.md': 'evil' }), /escapes/)
  })

  console.log('# declarative tool factory')
  test('compose tool maps $arg refs and renders', async () => {
    const calls: string[] = []
    const fakeTools = {
      register: (d: unknown) => () => {},
      async execute(input: { calls: { arguments: string }[] }) {
        calls.push(input.calls[0]!.arguments)
        return { results: [{ result: { content: [{ type: 'text', text: 'ran ok' }] } }] }
      },
    }
    const raw = JSON.stringify({
      name: 'run_check',
      description: 'Runs a check.',
      parameters: { script: { type: 'string' }, level: { type: 'integer' } },
      compose: { target: 'run_bash', args: { command: 'bash $arg.script', retries: 3, meta: { level: '$arg.level' } } },
    })
    const def = toolDefinitionFromRaw(raw, fakeTools as never) as {
      execute: (args: Record<string, unknown>) => Promise<unknown>
    }
    const out = (await def.execute({ script: 'check.sh', level: 2 })) as { target: string; outputs: string[] }
    assert.equal(out.target, 'run_bash')
    assert.deepEqual(out.outputs, ['ran ok'])
    const sent = JSON.parse(calls[0]!) as Record<string, unknown>
    assert.equal(sent.command, 'bash check.sh')
    assert.equal(sent.retries, 3)
    // a whole-value $arg. reference keeps the argument's own type
    assert.deepEqual(sent.meta, { level: 2 })
  })
  test('compose tool raises on missing argument', async () => {
    const fakeTools = {
      register: () => () => {},
      async execute() {
        return { results: [] }
      },
    }
    const def = toolDefinitionFromRaw(
      JSON.stringify({
        name: 't', description: 'd', parameters: {},
        compose: { target: 'x', args: { v: '$arg.missing' } },
      }),
      fakeTools as never,
    ) as { execute: (args: Record<string, unknown>) => Promise<unknown> }
    await assert.rejects(() => def.execute({}), /missing argument/)
  })

  console.log('# llm route resolution')
  const emptyCtx = { get: () => undefined } as unknown as Context
  test('first configured provider wins', () => {
    const route = resolveLlmRoute(emptyCtx, [
      { provider: '', model: 'a' },
      { provider: 'p2', model: 'm2' },
    ])
    assert.deepEqual(route, { provider: 'p2', model: 'm2' })
  })
  test('falls back to agent-default-model when all providers empty', () => {
    const fallbackCtx = {
      get: (name: string) => (name === 'agentDefaultModel'
        ? { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-v4-pro' }) }
        : undefined),
    } as unknown as Context
    const route = resolveLlmRoute(fallbackCtx, [{ provider: '', model: '' }])
    assert.deepEqual(route, { provider: 'deepseek-official', model: 'deepseek-v4-pro' })
  })
  test('fails loud when neither config nor default model exists', () => {
    assert.throws(
      () => resolveLlmRoute(emptyCtx, [{ provider: '', model: '' }]),
      /no LLM route/,
    )
  })

  console.log('# default prompt file-path wording')
  test('propose prompt lists bare paths, not "skill: <path>"', () => {
    assert.ok(!DEFAULT_PROPOSE_PROMPT.includes('- skill: {{name}}/SKILL.md'))
    assert.match(DEFAULT_PROPOSE_PROMPT, /skill\s+-> \{\{name\}\}\/SKILL\.md/)
    assert.match(DEFAULT_PROPOSE_PROMPT, /never "skill: \{\{name\}\}\/SKILL\.md"/)
  })
  test('compose prompt requires exactly {{promptRel}} as the file attribute', () => {
    assert.ok(!DEFAULT_COMPOSE_PROMPT.includes('- skill: {{name}}/SKILL.md'))
    assert.match(DEFAULT_COMPOSE_PROMPT, /\{\{promptRel\}\}/)
  })

  await Promise.all(pending)
  await rm(dir, { recursive: true, force: true })
  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`)
  process.exitCode = failures === 0 ? 0 : 1
}

void main()
