# DESIGN — dsh-self-evolve

## 1. 问题与定位

DSH（DeepSeek Harness）的一切能力都是 Cordis 插件：tool、skill、agent preset、system-prompt section 各有注册 API，且均返回 disposer。这意味着 harness 资产不仅能被写盘，还能**在同一会话内热替换**。本插件利用这一点，把 RSI（Recursive Self-Improvement）研究里六个框架的机制收缩成一个 DSH 原生插件：

- 资产 = skill（SKILL.md）、tool（声明式 JSON）、agent（preset JSON）、prompt（section 文本）
- 改进循环 = Propose–Probe–Compose（Harness²）+ Controller/Lab 拆分与回执（RSIComposer）
- 防过拟合 = 编辑预算退火 + critic + pruner（RRSI）
- 防自利 = guardrail/evaluate 在可变表面之外（RSIHub）
- 可逆性 = 版本化资产 + Lifeline 快照 + 一键回滚（DarwinAgent / GBase）
- 长程学习 = 经验库（cue/lesson/evidence/confidence）喂给后续提案（Harness² library / DarwinAgent wiki）
- 多层闭环 = 循环自身的阶段提示词也是 prompt 资产（ForeRSI 的工作流层 / RSIComposer 的 Self-Reflection Lab）

## 2. 可编辑表面（Surface）——v3 起为开放注册表

镜像 Harness² 的 `SurfaceSpec`：每种资产一个路径模板、一条名称规则、一套 schema 校验。v3 将封闭联合类型重构为 **KindAdapter 注册表**（`src/kinds/`）：`KindAdapter` 接口（primaryRel/discoverNames/readAsset/validate/absorb/restoreFiles/removeFiles/contentOf/probeStyle/mountCandidate）由内置四种与 config 声明的 `customAssets` 文件类适配器实现；`ctx.selfEvolve.registry.register()` 对其它插件开放（ForeRSI 式扩展）。未知 kind 在启动时 fail loud。

| 资产 | 磁盘形态（managedDir） | 运行时注册 | 名称规则 |
|---|---|---|---|
| skill | `name/SKILL.md` | `ctx.skills.register`（rank 250）+ 写入 `skillDirs[0]` | `^[a-z0-9]+(?:-[a-z0-9]+)*$` |
| tool | `name.json` | `ctx.tools.register(compose 工具)` | `^[a-z0-9_]+$` |
| agent | `name/agent.json`（v3 含可选 `plugins` 完整行组合） | `ctx.agentPresets.register`（行名必须 ∈ `presetRowAllowlist`） | kebab-case |
| prompt | `name.md`（`:` → `_`，Windows 安全） | `ctx.systemPrompt.section` | kebab-case |
| 自定义文件类（customAssets） | 单个 `file` 相对路径 | 写 `liveFile`（AGENTS.md 等，经 agent-instructions 每步投影生效；可选 systemPrompt 热挂） | id 即名称，模型不可改名 |

**编辑契约 omit-is-inherited**：提案只携带它要改的文件与完整新内容；校验器要求路径恰为 `name/SKILL.md` 等模板，任何其它路径/多余字段/逃逸路径即拒。工具资产的白名单字段设计保证**可执行代码永远不是表面的一部分**（RSIHub：可变表面不含评分规则；这里进一步：不含代码）。

## 3. 一轮进化（epoch）

```
evolve_epoch(goal, kind?, name?)
 └─ snapshot: 所有台账资产的 kind→name→tree 写入 snapshots/<epoch>/
 └─ 对每个目标资产：
    1. readBase：从 live root 读当前树（prompt 循环提示词缺省为代码默认模板）
    2. evidence：当前资产在每条相关探针上各跑一次（共享基线证据，候选复用缓存）
    3. propose：INV（how the agent works）与 DOM（what it knows）各一个候选
       · 提案提示词 = evolve:propose 资产（可被进化！）或代码默认
       · 每个编辑必须追溯到证据时刻（divergence > repeated failure > risk）
       · 结构化输出 <plan> + <edit file>；解析失败带错误重试一次
    4. guardrail：validateProposal（路径/schema/泄露批评器/修剪器）
    5. probe：每个候选对每条探针做 A/B（工具=确定性回放，其余=行为探针）
    6. judge：匿名 A/B，只看行为；```choice + <why>；格式失败/调用失败 → 保基线
    7. compose（v2）：候选 ≥2 时跑 LLM 合成器（evolve:compose 提示词，同样是可进化资产），
       输出完整最终树 + kept|revised|dropped 决策链；合成结果过守卫后采纳；
       合成失败/被守卫拒绝 → 回退机械合并（judge 胜者合并、同文件冲突丢弃后者）
    8. absorb：写盘（skill 到 skillDirs[0]，其余到 managedDir）+ 运行时注册 +
       saveVersion(vNNNN) + ledger + absorb 回执
    9. reflect：整轮记录蒸馏为一条经验 → library/<kind>/INDEX.md
 └─ 预算退火：无采纳 → 下轮 maxEdits 减半（下限 1）；采纳 → 复位
```

回执（receipts）覆盖 propose/validate/probe/judge/absorb/reflect 每一步，含成本与 dry 标记，落盘 `receipts/<id>.json`——审计与续跑的事实基础（RSIComposer）。

## 4. 探针（Lab）

- **工具回放**（确定性，无模型）：探针用例携带 `toolCalls`；候选经临时注册后通过 `ctx.tools.execute` 走真实工具管线执行，跑完即 dispose。
- **agent-loop rollout（v2，skill/agent 默认）**：Harness² 式 Probe——候选热注册（skill 经 `ctx.skills.register`、agent 经临时 preset），`ctx.subagents.startActivation`（delivery:'caller'，provider 默认 `spawn` 进程内共享运行时）跑真实子 agent 完成探针任务；`session/event` 按 childId 过滤捕获 `[ACTION]/[OBSERVATION]/[ERROR]` 轨迹（截断 6000 字符）；输出 = 最终回答 + stopReason + 轨迹。基线侧同环境同轨迹，对比公平。
- **行为探针**（prompt 及回退）：把资产内容注入 system 后回答用例任务；基线输出按用例 id 缓存，避免重复调用。
- 探针用例只描述**工作**，不描述测量（BenchPrompts 的同类约束）；判定器永远拿不到编辑内容——评估独立于提案（DarwinAgent）。

## 5. 正则化与守卫（RRSI / RSIHub / Harness²）

1. **预算退火**：`maxEditsPerProposal` 随连续无采纳轮次收缩。
2. **critic（泄露批评器）**：提案文本与探针用例 ≥40 字符片段命中 → 拒绝。禁止把评测内容学进资产（与 `assert_tree_has_no_grader_verdicts` 同构）。
3. **pruner**：总编辑量 < `minEditChars` 丢弃；空提案解析层即拒。
4. **判定失败保基线**：格式错误、调用失败一律 chosen=base。
5. **质量门**：提案（LLM）→ 守卫（schema/泄露）→ 判定（独立 LLM）三段分离（GBase build→audit→adjudicate）。
6. **回滚路径**：每轮先快照；`evolve_rollback(epoch)` 销毁本插件持有的全部运行时注册、恢复快照文件、重注册快照版本；本轮新建且快照中不存在的技能目录被删除。

## 6. 经验库与自进化的自进化

- 每次采纳蒸馏一条 `<experience>`（cue/lesson/evidence/confidence）追加到 `library/<kind>/INDEX.md`，超出 `libraryMaxEntries` 丢最旧。
- 库文本整体注入后续提案提示词——跨轮次、跨任务的 harness 层学习（Harness² 的 R 库）。
- `evolve:propose` / `evolve:judge` / `evolve:reflect` 是普通 prompt 资产：对它们跑 epoch 即改进改进器。下一轮起循环读取新版本（每次 epoch 启动时从 managedDir 读取）。守卫同其它资产——坏掉的循环提示词会因解析失败被判定回退，且快照可回滚。

## 7. 自动进化层（v2）

手动 `evolve_*` 工具之外，插件默认挂一个自动层（`auto.ts` + `turn-tracker.ts`），使自进化**无需任何调用即持续进行**：

- **工具失败触发**：`tools/result` 事件上监听插件自有工具的 `isError` 失败（`ToolExecutionFailure` 判别字段，`packages/core/tools/src/contracts.ts`）。计数达 `errorThreshold` 且冷却已过 → 自动 epoch 针对该工具；失败调用的真实 `exec.arguments` 先落成探针用例（DarwinAgent：改进必须被度量，且证据确定性）。
- **turn 失败触发（v2）**：`session/event` 流经 TurnTracker（纯逻辑状态机，可单测）——跟踪每会话每 turn 经 `skill` 工具调用过的技能；`turn/end` 且 `reason.kind==='error'` 时把失败归属到这些技能。**隐私守卫**：真实会话内容永不落成探针用例；技能仅在已有同种探针用例时触发自动 epoch。
- **定时触发**：`intervalMinutes > 0` 时按周期自动 epoch；目标排序 = 失败数降序 → 最久未采纳。
- **预算**：每资产冷却、每会话/每天上限——自动进化不会烧无限 token；与 RSIComposer"宿主强制执行预算"对齐。
- 自动 epoch 与手动 epoch 完全同构（快照/回执/判定/合成/吸收/蒸馏），`absorb: 'never'` 可退化为只提案模式；全部计数与策略经 `evolve_status.autoEvolve` 可观测，日志/事件经 `self-evolve/note` 广播。

## 8. 并发与失效

- epoch 经服务内互斥串行化；并发请求排队。
- 所有运行时注册保存在 `live` map（disposer 随插件卸载自动归还，注册幂等：同名重注册先 dispose 旧者）。
- 技能写盘后由 skill-filesystem 的 watch 自动对外生效；会话内另有内存热注册。

## 9. 已知边界（v2）

- 工具资产是**声明式 compose**：够强到可验证（可回放、无代码），弱于人类写的插件；需要代码级新工具时，进化循环负责写出规格，人类/插件补实现。
- agent 资产挂载 persona + 工具偏好；preset 的完整 cordis 行组合超出表面（宿主 profile 决定工具可用性）。
- agent-loop 探针依赖 `subagents`/`agents`/`sessions` 服务（dsh-base 均有）；不可用时自动回退行为探针，回执记录回退原因。探针子 agent 在 `managedDir/probe-work` 工作目录运行。
- turn 失败触发依赖 turn 内出现过 `skill` 工具调用（目录注入或显式调用均可）；直接写在提示词里、未走 skill 工具的技能无法归属。
- 探针/判定/提案用独立模型角色，与提案者分离；未做跨进程锁，多实例共享同一 stateDir 时应串行使用。
- 回执支持人工续跑（按回执重放），未实现自动断点续传。
