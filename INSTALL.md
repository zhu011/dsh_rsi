# dsh-self-evolve 安装指南

## 前置条件

- 一台装了 **DeepSeek Harness (DSH)** 的机器（CLI `dsh` 可用；0.1.0-rc.6 与 0.2.x 均支持）
- 一个可用的大模型路由。三角色的 provider/model 在配置里显式指定（如 `deepseek-official`/`deepseek-v4-pro`）；不设则回退宿主的 `agent-default-model`，两者皆无时 epoch 会直接报错

## 方式一：tarball 安装（推荐，发布物）

```sh
# 1. 获取发布包（本仓库 releases，或本地打包：cd 插件源码目录 && npm pack）
# 2. 安装进 profile（首次会初始化 profile）
dsh plugin --profile web add ./dsh-self-evolve-0.1.0.tgz
# 3. 启动
dsh --profile web
```

## 方式二：目录直链（开发/源码安装）

```sh
git clone <本仓库> dsh-self-evolve
dsh plugin --profile web add ./dsh-self-evolve        # 需要先构建出 lib/（见下）
dsh --profile web
```

源码构建（需要旁边有一个 DSH 源码仓库，或设置 `DSH_REPO` 环境变量指向它）：

```sh
# 默认假设 DSH 仓库在 ../deepseek-harness；否则：
export DSH_REPO=/path/to/deepseek-harness

node scripts/link-deps.mjs       # 零网络链接开发依赖（junction/symlink）
node "$DSH_REPO/node_modules/typescript/lib/tsc.js" --noEmit -p tsconfig.json   # 类型
node --import "$DSH_REPO/node_modules/tsx/dist/loader.mjs" test/unit.test.ts    # 单测
node "$DSH_REPO/node_modules/tsdown/dist/run.mjs"                               # 构建 lib/
```

## 验证安装成功

启动日志出现四行：

```
[dsh-self-evolve] loaded: assets=[skill,tool,agent,prompt] state=~/.dsh/self-evolve
[dsh-self-evolve] tools registered: evolve_status/epoch/propose/rollback/add_probe
[dsh-self-evolve] panel API: /api/self-evolve
[dsh-self-evolve] auto-evolve: error-triggered epochs at 3 failures (...)
```

Web UI：设置区出现 **Self Evolution** 面板（版本时间线 / 回执链 / 探针管理 / 回滚 / 自动层状态）。

## 配置（profile 的 cordis.patch.yml，顶层行按 id 覆盖）

```yaml
- id: self-evolve
  config:
    assets: [skill, tool, agent, prompt]          # 启用的进化种类
    skillDirs: ['~/.dsh/skills']                  # 技能目录（不设则用 managedDir/skills）；发现按目录名匹配
    # 提案/判定/探针三角色的模型路由（必配项：全空会回退 agent-default-model，皆无则 epoch 报错）
    proposerProvider: deepseek-official
    proposerModel: deepseek-v4-pro
    judgeProvider: deepseek-official
    judgeModel: deepseek-v4-pro
    probeProvider: deepseek-official
    probeModel: deepseek-v4-pro
    reasoningEffort: ''                           # 可选：off|low|high|max；空=用路由默认。路由默认 effort 偏高时探针可能空输出，设 off
    autoEvolve:
      enabled: true
      errorThreshold: 3
      intervalMinutes: 0                          # >0 开启定时进化
      absorb: auto
    probe:
      agentLoop:
        enabled: true
        provider: spawn
```

改完 `cordis.patch.yml` 会被运行中的 DSH **热重载**（profile 用户 patch 层，无需重启；重启前用旧配置的 epoch 可能仍在跑）。

阶段提示词（`evolve:propose` / `evolve:judge` / `evolve:compose` / `evolve:reflect`）是可覆盖资产：在 `~/.dsh/self-evolve/assets/` 下放 `evolve_propose.md` 等文件即取代内置默认模板（注意：手动覆盖不进入版本台账）。

进阶：文件类对象与预设文件见 README「自定义进化对象」章节。

## 快速上手（5 分钟）

```sh
cp -r examples/doc-review ~/.dsh/skills/          # 目录名 = 技能名（发现按目录名）
cp examples/probe-doc-review.json ~/.dsh/self-evolve/probes/
```

启动 DSH，在会话里说：

> 用 evolve_epoch 对 doc-review skill 跑一轮进化，goal：让审查更严格地发现数字矛盾与章节缺失

跑完在 Self Evolution 面板查看 v2 版本、回执链与 diff；`evolve_rollback` 可随时回滚到快照。

## 排障

| 现象 | 原因 | 处理 |
|---|---|---|
| epoch 返回 `no evolvable assets matched` | 发现按**目录名**扫描 `skillDirs[0]`（每个技能目录需含 SKILL.md 且 frontmatter `name` = 目录名） | 把 `skillDirs` 指向真实技能根（如 `~/.dsh/skills`），并核对目录名 |
| 回执 `llm call finished with error (CODE: 详情)` | 模型路由不存在（`NO_ADAPTER`）或 API 层失败 | 检查三角色 provider/model 是否与本机注册的路由一致（`~/.dsh/settings.yaml` 的 `agent-default-model` 是权威值），或检查 API 额度/参数 |
| probe 报 `session "…" already exists` | 探针会话 id 与持久化会话冲突（旧版本 bug） | 升级到探针会话使用唯一 id 的版本；升级前可临时 `probe.agentLoop.enabled: false` 走行为探针回退 |
| 探针输出为空 / 判定器说 `no usable output` | 路由默认 reasoningEffort 偏高（如 high），thinking 吃光 maxTokens 预算 | 设 `reasoningEffort: off`（插件配置）或 `llm-deepseek.reasoningEffort: off`（全局）；新版本探针 maxTokens 已放宽到 8192 |
| 提案被 guardrail 拒：`must edit "doc-review/SKILL.md"; got skill: doc-review/SKILL.md` | 默认提示词旧的 `- skill: <path>` 列表有歧义（模型把 `skill:` 当路径前缀） | 升级到修正提示词的版本，或在 `assets/evolve_propose.md` 显式写明 `file` 属性是不带前缀的裸路径 |
| 改配置不生效 | 插件配置在 profile 的 `cordis.patch.yml`，按 entry `id: self-evolve` 覆盖；整块替换而非合并 | 确认 patch 的 `id` 与插件 entry id 一致（`self-evolve`），并等热重载或重启 |

## 卸载

```sh
dsh plugin --profile web remove dsh-self-evolve
rm -rf ~/.dsh/self-evolve        # 可选：清掉进化数据（回执/版本/经验库）
```
