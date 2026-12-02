# GME 工作台 · Windows

GME 的 DSH 工作台通过统一入口访问测试生成、摘要生成、克隆检测等能力，并保留任务记录。每个插件拥有独立仓库。这个仓库保存 Windows 启动入口、配置生成器、技能、集成测试，以及各组件的固定提交。`platform.json` 记录本次发布所对照的本机或 3081 正式配置的项目插件和加载顺序。

## 安装和启动

```bash
git clone --recurse-submodules https://github.com/AlwaysOn4GME/gme-workbench-windows.git
cd gme-workbench-windows
```

Windows x64 安装 Git 和 Node.js 24.22.2 后运行

```powershell
npm.cmd install --prefix .tools/dsh-0.2.2-rc.5 --save-exact @deepseek-ai/dsh@0.2.2-rc.5
.\start_workbench.ps1 --dump-config
.\start_workbench.ps1
```

可以用 `GME_NODE` 和 `GME_DSH_RUNTIME` 指向已有的 Node 可执行文件和运行时安装目录。原 Windows 环境使用的第三方知识库扩展 `@wxg-prc-cpg/dsh-weknora` 可由管理员按授权另行安装。

## 配置能力

首次启动建立独立的 `.state/dsh-home/profiles/web/`。在 DSH 中配置模型供应商，在本机准备已授权的 GME、ACIS、测试及编译工具。测试生成依照 [插件运行时说明](agent/plugin/test-generation/runtime/README.md) 配置引擎。缺陷修复从获授权的参考检出使用 `runtime/prepare-repair.mjs` 生成 `repair-engine/`。摘要生成依照 [插件说明](agent/plugin/gme-summary/README.md) 配置 Python 侧进程。飞书和 GitHub 入口通过主机上的私有配置文件启用。`GME_AUTO_CONFIG` 等自动任务设置应来自部署配置。接口优化的仓库授权、计时规则及执行器要求见 [接口优化说明](agent/plugin/gme-interface-optimization/README.md)。

## 维护

通过插件仓库提交改动，在独立工作目录验证后更新对应子模块指针及 `platform.json`。检出平台提交后运行 `git submodule update --init --recursive`。用 `git submodule status` 核对版本。恢复旧平台提交时沿用同样步骤，先备份持久化任务数据。面板加载由 `bundles` 控制。插件库可包含仅供开发、兼容或示例使用的组件。

| 组件 | 职责 | 此平台默认状态 |
| --- | --- | --- |
| [clone-refactor](https://github.com/AlwaysOn4GME/agent-clone-refactor) | 克隆重构工具 | 启用 |
| [comment-generation](https://github.com/AlwaysOn4GME/agent-comment-generation) | 注释生成工具 | 可选源码 |
| [gme-always-on](https://github.com/AlwaysOn4GME/agent-gme-always-on) | 飞书与 GitHub 消息、定时任务和 PR 跟踪 | 启用 |
| [gme-capability-clone-detection](https://github.com/AlwaysOn4GME/agent-gme-capability-clone-detection) | 克隆检测任务能力 | 启用 |
| [gme-capability-clone-refactor](https://github.com/AlwaysOn4GME/agent-gme-capability-clone-refactor) | 克隆重构任务能力 | 启用 |
| [gme-capability-summary](https://github.com/AlwaysOn4GME/agent-gme-capability-summary) | 旧版摘要任务能力 | 可选源码 |
| [gme-chat-intake](https://github.com/AlwaysOn4GME/agent-gme-chat-intake) | 对话入口、自动任务和隔离执行器 | 启用 |
| [gme-clone-reports](https://github.com/AlwaysOn4GME/agent-gme-clone-reports) | 克隆报告浏览 | 启用 |
| [gme-evidence](https://github.com/AlwaysOn4GME/agent-gme-evidence) | 任务证据与产物归档 | 启用 |
| [gme-example-capability](https://github.com/AlwaysOn4GME/agent-gme-example-capability) | 插件接入示例 | 可选源码 |
| [gme-interface-optimization](https://github.com/AlwaysOn4GME/agent-gme-interface-optimization) | 接口性能扫描、优化任务与正式 CI 回执 | 可选源码 |
| [gme-legacy-pages](https://github.com/AlwaysOn4GME/agent-gme-legacy-pages) | 兼容任务页面 | 启用 |
| [gme-pr](https://github.com/AlwaysOn4GME/agent-gme-pr) | PR 发布工具 | 可选源码 |
| [gme-remote-web](https://github.com/AlwaysOn4GME/agent-gme-remote-web) | 远程工作台 Web 扩展 | 启用 |
| [gme-source-catalog](https://github.com/AlwaysOn4GME/agent-gme-source-catalog) | 源码范围与接口目录 | 启用 |
| [gme-summary](https://github.com/AlwaysOn4GME/agent-gme-summary) | 摘要生成 | 启用 |
| [gme-task](https://github.com/AlwaysOn4GME/agent-gme-task) | 任务状态与持久化 | 启用 |
| [gme-verify](https://github.com/AlwaysOn4GME/agent-gme-verify) | 构建、测试和任务验收 | 启用 |
| [gme-workbench](https://github.com/AlwaysOn4GME/agent-gme-workbench) | GME 工作台导航与统一任务历史 | 启用 |
| [gme-worktree](https://github.com/AlwaysOn4GME/agent-gme-worktree) | 任务专属 Git 工作树 | 启用 |
| [shared](https://github.com/AlwaysOn4GME/agent-gme-shared) | 工作树、安全检查、C++ 分析和会话共用库 | 共用代码 |
| [test-generation](https://github.com/AlwaysOn4GME/agent-test-generation) | 测试生成与缺陷修复 | 启用 |
