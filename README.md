# dsh-self-evolve

DSH 自进化插件：让 DeepSeek Harness 的 **skill、tool（声明式）、agent（preset）、prompt（system-prompt section 与进化循环自身的阶段提示词）** 在一个受守卫的闭环中自我改进。

```
快照(Lifeline) → 基线探针(证据) → 提案 INV+DOM(预算) → 守卫验证(泄露批评器/修剪器)
→ 探针(A/B 行为对比，skill/agent 走真实 agent-loop rollout) → 独立判定(匿名)
→ LLM 合成(kept|revised|dropped 决策链，失败回退机械合并) → 吸收(版本+台账) → 反思蒸馏(经验库)
```

## 设计来源

| 参考 | 吸收的设计 |
|---|---|
| Harness²（Google，[arXiv:2610.14224](https://arxiv.org/abs/2610.14224)） | 可编辑表面（omit-is-inherited 编辑契约）、INV/DOM 双维度提案、共享基线证据、匿名 A/B 选择、经验库（cue/lesson/evidence/confidence）、失败回退保基线 |
| RSIComposer | Controller（本插件服务）↔ Lab（探针环境）拆分、回执（receipts）支持审计与续跑、预算强制 |
| RRSI | 编辑预算退火（连续无采纳则收缩）、critic（泄露批评器）、pruner（最小编辑量） |
| RSIHub | guardrail 与 evaluate 在可变表面之外——候选永远改不了判定器、探针集和校验器 |
| DarwinAgent | 版本化资产（每次采纳留 vNNNN）、"改进必须被度量"（无探针即无采纳） |
| GBase | Lifeline 快照 + 一键回滚、质量门（提案→守卫→独立判定） |
| ForeRSI | 多层闭环：任务层改进资产，harness 层用经验库改进"改进器"本身 |

详细映射见 [DESIGN.md](DESIGN.md)。

## 接入 DSH

本仓库根目录**就是插件包**（`package.json` 在根），可直接安装。详见 [INSTALL.md](INSTALL.md)。

### 方式 A：tarball 安装（推荐）

```sh
npm pack                                 # 产出 dsh-self-evolve-0.1.0.tgz（71.8 KB，含预构建 lib/）
dsh plugin --profile web add ./dsh-self-evolve-0.1.0.tgz
dsh --profile web
```

### 方式 B：目录直链（开发/源码安装）

```sh
git clone <本仓库> && cd dsh_rsi
npm run build                            # 构建 lib/（需要 DSH 源码仓库：DSH_REPO 环境变量或 ../deepseek-harness）
dsh plugin --profile web add .
dsh --profile web
```

启动日志出现 `[dsh-self-evolve] loaded ...` 即加载成功；Web UI 设置区出现 Self Evolution 面板。

peer 依赖（`@deepseek-ai/cordis`、`schemastery`、`dsh-tools`、`dsh-llm`）由宿主 DSH 提供，插件自身零运行时第三方依赖（js-yaml 已打进 Node 半）。

## 自动进化（无需任何调用，装上就在跑）

插件默认开启自动进化层，三个触发器 + 硬预算：

1. **工具失败触发**：监听 `tools/result`——插件拥有的工具每次执行失败（`isError`）计数，达到阈值即自动跑一轮针对该工具的 epoch。**失败调用的真实参数会先被记录成探针用例**，保证这轮进化有确定性证据。
2. **会话 turn 失败触发**：监听 `session/event` 的 `turn/end`——错误结束的 turn 会归属到该 turn 里调用过的技能（经 `skill` 工具的调用参数），技能失败计数达阈值即自动进化该技能。**隐私守卫**：真实会话内容永不落盘为探针用例；技能只有在已有同种探针用例时才会触发（先 `evolve_add_probe` 补一条即可启用）。
3. **定时触发**：`autoEvolve.intervalMinutes` 设 >0 后按周期自动进化（优先失败最多、其次最久未采纳的资产），默认关闭。

判定通过的修复自动吸收（`autoEvolve.absorb: auto`，可改 `never` 只提案）。预算约束：每资产冷却 `cooldownMinutes`（默认 30）、每会话 `maxEpochsPerSession`（3）、每天 `maxEpochsPerDay`（12）。自动轮次与手动轮次走同一条循环——快照、回执、回滚完全一致，`evolve_status` 的 `autoEvolve` 字段暴露全部计数与策略。关闭：`autoEvolve.enabled: false`。

## 探针（Lab）

- **工具**：确定性回放——探针用例的输入经 `ctx.tools.execute` 走真实工具管线，无模型调用。
- **skill/agent（默认）**：**真实 agent-loop rollout**（Harness² 式 Probe）——候选热注册后，用 `ctx.subagents.startActivation` 跑真实子 agent 完成探针任务，按 `[ACTION]/[OBSERVATION]/[ERROR]` 语法捕获轨迹，判定器看到的是行为轨迹而非单发回答。`probe.agentLoop.provider` 默认 `spawn`（进程内，继承运行时热注册）；`enabled: false` 或 subagents 不可用时回退单发行为探针。
- **prompt**：单发行为探针（避免 systemPrompt section 的全局注册污染主会话）。

## 自定义进化对象（v3：可配置的进化面）

进化面从"内置四种"升级为**适配器注册表**：`assets` 列表现在是开放的 `string[]`，除内置 `skill/tool/agent/prompt` 外，可直接在配置里声明**文件类进化对象**（零代码），其他 DSH 插件也可经 `ctx.selfEvolve.registry.register()` 注册自定义适配器。

### 文件类对象：AGENTS.md / 长期记忆

```yaml
# profile 的 cordis.patch.yml（顶层行按 id 覆盖已安装的插件行）
- id: self-evolve
  config:
    assets: [skill, tool, agent, prompt, memory, project-rules]
    customAssets:
      - id: memory                     # 进化种类名（进 assets 列表即启用）
        label: 长期记忆
        file: memory.md                # 版本化副本位置（managedDir 内）
        liveFile: '~/.dsh/memory.md'   # 真实生效位置（吸收时写入）
        runtime: systemPrompt          # file=仅写盘；systemPrompt=另热挂提示词段
        probe: behavioral              # behavioral | agentLoop（全局链文件可走真实 agent）
      - id: project-rules
        label: 项目规则
        file: AGENTS.md
        liveFile: '~/projects/my-project/AGENTS.md'   # 项目级 AGENTS.md（agent-instructions 每步投影刷新）
        runtime: file
        probe: behavioral
```

规则：提案只许编辑该资产声明的**一个文件**；吸收只写声明的 liveFile（绝不递归/目录操作）；回滚恢复或删除该文件；`runtime: systemPrompt` 时内容另热挂为 `self-evolve:file:<id>` 提示词段（会话内立即生效）。

### 模式（agent preset）进化

agent 资产新增可选 `plugins` 字段——进化**完整的声明式 preset 行组合**（模式本身），不再局限于 persona：

```json
{
  "id": "docs-mode", "name": "Docs Mode",
  "description": "A documentation-focused mode.",
  "persona": "You are a careful technical documentation writer...",
  "tools": ["read_file"],
  "plugins": [
    { "id": "persona", "name": "@deepseek-ai/dsh-persona",
      "config": { "prefix": "You are a documentation reviewer.", "complete": true } }
  ]
}
```

**信任边界**：每个行（含 group 递归）的包名必须在 `presetRowAllowlist` 内（默认仅 `@deepseek-ai/dsh-persona`）；任何指向代码的写法（路径/`file:`/未知包）被守卫拒绝——模式可以进化它的组合，永远不能进化出代码。要进化你自己的模式：把该模式涉及的包显式加进白名单，即为授权。

### 预设文件（rc.6 用户根）直接进化

用户自己的预设文件（`~/.dsh/.agent-presets/<id>/agent.cordis.yml`，Agent 预设页的用户层）也可以作为进化对象：

```yaml
config:
  assets: [skill, tool, agent, prompt, preset-file]
  presetFiles:
    - id: docs-mode          # 预设 id（kebab；不要与内置 standard/minimal 重名）
      label: Docs Mode
  presetRowAllowlist: ['@deepseek-ai/dsh-persona', '@deepseek-ai/dsh-tool-fs']
```

守卫按 `dsh-agent-presets` 自身的挂载规则执行：persona 是唯一允许的顶层行、其余行必须在带 `isolate` realm 的 group 内、包名全部过白名单。吸收 = 写文件（下次启动生效）+ `ctx.agentPresets.register` 热注册（会话内立即可用）；探针走 agent-loop（候选预设直传 `agentPreset`）。

## 配置（cordis.patch.yml 可覆盖，schema 校验 + 默认值）

| 字段 | 默认 | 说明 |
|---|---|---|
| `stateDir` | `~/.dsh/self-evolve` | 回执/版本/快照/经验库/探针集根目录 |
| `managedDir` | `<stateDir>/assets` | 插件拥有的资产副本根 |
| `skillDirs` | `[]` → `<managedDir>/skills` | 可进化技能目录；建议指向 `~/.dsh/skills`（filesystem provider 原生发现，watch 自动刷新）。发现按**目录名**匹配（目录名 = 技能名 = SKILL.md 的 frontmatter `name`） |
| `assets` | 内置四种 | 启用的进化种类（`string[]`，可含 customAssets id） |
| `customAssets` | `[]` | 文件类进化对象声明（见上节） |
| `presetFiles` | `[]` | 用户预设文件进化对象（见上节） |
| `presetRowAllowlist` | `['@deepseek-ai/dsh-persona']` | 模式/preset 行的包名白名单 |
| `proposer/judge/probeProvider+Model` | `''` → `agent-default-model` → epoch 报错 | 提案/判定/探针三角色的模型路由。全空时回退宿主 `agent-default-model`（如 `deepseek-official`/`deepseek-v4-pro`）；两者皆无则 epoch 直接报可行动的错（不会等到 LLM 调用失败） |
| `reasoningEffort` | `''`（用路由默认） | 所有进化 LLM 调用（提案/判定/探针/合成/反思）的 reasoning effort：`off`\|`low`\|`high`\|`max`。路由默认 effort 偏高时 thinking 会吃光固定 maxTokens 预算（探针空输出、判定器见 `no usable output`）——此时设 `off` |
| `maxEditsPerProposal` | 6 | RRSI 编辑预算（无采纳连续退火，下限 1） |
| `maxCandidates` | 2 | 每目标每维度候选数（INV + DOM） |
| `minEditChars` | 20 | 修剪器下限 |
| `autoAbsorb` | false | 保留为未来开关；当前吸收发生在判定通过后的同一步（回执可审计，快照可回滚） |
| `dryRun` | false | 全局只提案不写盘 |
| `autoEvolve` | 见上节 | `{ enabled, errorThreshold, intervalMinutes, cooldownMinutes, absorb, maxEpochsPerSession, maxEpochsPerDay }` |
| `probe.agentLoop` | `{enabled: true, provider: 'spawn', cwd: '', timeoutMs: 300000}` | 真实 agent-loop 探针开关与运行参数 |

## 资产格式

提案（与吸收）以 `<edit file="...">完整新内容</edit>` 结构化回复提交；校验器拒绝任何偏离可编辑表面的路径/字段。

- **skill** — `name/SKILL.md`（frontmatter 必含 kebab-case `name` + `description`；正文为指令）。吸收 = 写入 `skillDirs[0]`（filesystem provider 自动发现）+ `ctx.skills.register` 热注册（rank 250，会话内立即生效）。
- **tool** — `name.json`，纯声明、**永不包含可执行代码**：
  ```json
  {
    "name": "run_check",
    "description": "Runs a check script and returns its output.",
    "parameters": { "script": { "type": "string", "required": true } },
    "compose": { "target": "run_bash", "args": { "command": "bash $arg.script" } }
  }
  ```
  吸收 = 动态 `ctx.tools.register`（compose 语义：把候选参数映射为对另一个已注册工具的一次调用）。
- **agent** — `name/agent.json`：
  ```json
  {
    "id": "docs-agent", "name": "Docs Agent",
    "description": "A documentation specialist agent.",
    "persona": "You are a careful technical documentation writer...",
    "tools": ["read_file"]
  }
  ```
  吸收 = `ctx.agentPresets.register`（persona 挂载 + 工具偏好记录；可用工具受宿主 profile 约束）。
- **prompt** — `name.md`，吸收 = `ctx.systemPrompt.section`（order 300）。其中 `evolve:propose`、`evolve:judge`、`evolve:reflect` 是循环自身的阶段提示词——进化它们即进化"改进器"本身（harness 层递归）。

## 第一个 epoch（5 分钟上手）

种子示例在 `examples/`：一个可进化的 `doc-review` skill 和一条配套探针用例。

1. 把示例 skill 放进可进化目录（插件已按 INSTALL.md 装好并启动）：
   ```sh
   cp -r examples/doc-review ~/.dsh/skills/
   cp examples/probe-doc-review.json ~/.dsh/self-evolve/probes/
   ```
2. 在会话里对 agent 说（先干跑看提案）：
   ```
   用 evolve_propose 对 doc-review 干跑一轮，goal：让审查更严格地发现数字矛盾与章节缺失。
   满意后，用 evolve_epoch 正式执行；再用 evolve_status 查看版本、回执与经验库。
   ```
3. 回滚演练：`evolve_rollback` 回到 epoch 之前的快照，skill 恢复原状。

## 模型侧工具

| 工具 | 作用 |
|---|---|
| `evolve_status` | 版本台账、快照列表、探针集、最近回执 |
| `evolve_epoch` | 跑一个完整进化轮次（goal 必填；kind/name/probe_ids/dry_run 可选） |
| `evolve_propose` | 干跑：提案+探针+判定，零写盘，先看再决定 |
| `evolve_rollback` | 回滚到任一快照（销毁运行时注册、恢复文件、重注册快照版本） |
| `evolve_add_probe` | 增长探针集（评价侧；用例描述工作本身，永不描述评分） |

## 守卫（guardrails）

1. 路径/名称规则（skill/agent/prompt kebab-case、tool `[a-z0-9_]+`）；逃逸路径拒绝。
2. 资产 schema 校验（frontmatter、JSON 白名单字段、`run_code` 禁作 compose 目标）。
3. **泄露批评器**：提案不得引用探针用例原文（≥40 字符片段命中即拒）——防基准过拟合，与 Harness² `assert_tree_has_no_grader_verdicts` 同构。
4. 修剪器：总编辑量 < `minEditChars` 的提案丢弃。
5. 判定器只见行为不见编辑（DarwinAgent：评估引用不进生成输入）；判定失败回退保基线。
6. 每次采纳 = 快照 + 版本 + 回执 + 台账 + 经验条目；任何一步失败都有回滚路径。

## 验证

```sh
npm run typecheck    # 类型（经 scripts/devtool.mjs 解析 DSH_REPO 或 ../deepseek-harness）
npm test             # 单元测试（51 项：校验器/解析器/存储/适配器/工具工厂）
npm run build        # 双产物构建（lib/index.js + lib/client.js）
```

## 目录

```
dsh-self-evolve/
├── cordis.patch.yml      bundle 层（insert 插件行）
├── package.json          dsh.bundle 清单；peer 依赖由宿主提供
├── tsdown.config.ts      独立构建（不扫 monorepo workspace）
├── scripts/link-deps.mjs 零网络 junction 链接开发依赖
├── src/
│   ├── index.ts          入口：服务 + 子 fiber 注册工具
│   ├── config.ts         Schemastery schema
│   ├── service.ts        Controller（状态/轮次/回滚/探针环境）
│   ├── kinds/            进化对象适配器注册表（内置四种 + customAssets 文件类）
│   ├── auto.ts           自动进化层（工具/turn 失败触发 + 定时触发 + 预算）
│   ├── turn-tracker.ts   会话 turn 失败归属（纯逻辑状态机）
│   ├── loop.ts           进化循环编排（含预算退火与合成集成）
│   ├── compose.ts        LLM 合成器（kept|revised|dropped 决策链）
│   ├── surface.ts        可编辑表面：发现、校验、泄露批评器
│   ├── propose.ts        INV/DOM 提案 + 结构化解析
│   ├── probe.ts          Lab 探针（回放/行为）
│   ├── select.ts         匿名 A/B 判定
│   ├── absorb.ts         吸收 + 回滚（唯一接触运行时注册表的模块）
│   ├── reflect.ts        经验蒸馏
│   ├── tool-factory.ts   声明式 compose 工具工厂
│   ├── llm-client.ts     ctx.llm.stream 封装
│   └── store.ts          回执/版本/快照/经验库/探针存储（原子写）
└── test/unit.test.ts
```
