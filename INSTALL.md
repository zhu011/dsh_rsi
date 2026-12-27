# dsh-self-evolve 安装指南

## 前置条件

- 一台装了 **DeepSeek Harness (DSH)** 的机器（CLI `dsh` 可用；0.1.0-rc.6 与 0.2.x 均支持）
- 一个可用的大模型路由（提案/判定/探针三角色默认走 `deepseek`/`deepseek-chat`，可在配置里改）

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
    skillDirs: ['C:/Users/you/.dsh/skills']       # 技能目录（不设则用 managedDir/skills）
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

进阶：文件类对象与预设文件见 README「自定义进化对象」章节。

## 快速上手（5 分钟）

```sh
cp -r examples/skill-doc-review ~/.dsh/skills/
cp examples/probe-doc-review.json ~/.dsh/self-evolve/probes/
```

启动 DSH，在会话里说：

> 用 evolve_epoch 对 doc-review skill 跑一轮进化，goal：让审查更严格地发现数字矛盾与章节缺失

跑完在 Self Evolution 面板查看 v2 版本、回执链与 diff；`evolve_rollback` 可随时回滚到快照。

## 卸载

```sh
dsh plugin --profile web remove dsh-self-evolve
rm -rf ~/.dsh/self-evolve        # 可选：清掉进化数据（回执/版本/经验库）
```
