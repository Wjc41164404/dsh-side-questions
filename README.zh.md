# dsh-side-questions（侧边多窗口临时对话与任务栏插件）

[English](README.md) | 中文

为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）提供类似 Antigravity / Qoder 的**侧边任务栏**与**多窗口临时对话**能力，支持多标签、左右分屏与独立浮窗，基于主会话历史或实时流式生成内容发起临时对话，全程不打断主会话运行。

## 核心功能

- **划选文本即时侧边栏提问**：在主会话中选中任意文字（包括已完成回复、正在流式生成中的回复、代码块、思考过程、用户消息或工具输出），立即弹出悬浮操作条，提供 **侧边栏提问**、原生 **引用**、**追加引用到侧边** 与 **分屏打开**。
- **多窗口打开与管理**：
  - **顶部胶囊与侧边任务栏**：点击 `侧边对话` 一键新建侧边对话，或通过下拉任务栏以 **新建标签**、**左右分屏**、**独立浮窗** 三种形态打开与切换多个窗口。
  - **右侧栏 `+` 菜单与标签右键菜单**：支持通过右侧栏 `+` 引导页和标签右键菜单快速多开标签、分屏或浮窗。
  - **全局快捷键**：`Ctrl+Shift+L`（macOS 为 `Cmd+Shift+L`）快速打开侧边对话并自动带入当前选中文本。
- **完整模型、思考强度切换与图文输入**：
  - 草稿页与续接对话页均支持搜索并切换 Provider / 模型、思考强度档位，以及图片附件（选择、粘贴截图、拖拽上传），并在不支援视觉的模型选中图片时提前给出明确提示。
  - 后台持久化各子对话的模型选择，在冷恢复时自动同步恢复模型与思考强度。
- **实时生成继承与冷历史自动唤醒**：
  - 主对话尚在流式生成中未触发 `turn/end` 时，自动采集未结算事件与当前屏幕实时输出作为 `liveContext` 传入侧边子对话；支持一键抓取最新输出。
  - 在历史冷会话中发起侧边提问时，自动通过 `sessionController.resolveAgent` 唤醒父会话上下文。
- **草稿持久化与幂等防重**：每个标签独立持久化草稿与重试幂等状态，刷新不丢失且重试不重复建子会话。

## 安装方式

### DSH 桌面端 / dsh-market 插件市场

可在 **插件 → 插件市场** 中搜索 `dsh-side-questions` 一键安装，或直接安装 Release 预构建压缩包。

### DSH CLI

```sh
dsh plugin --profile web add github:Wjc41164404/dsh-side-questions
```

或使用 Release 预构建包安装（无需 Git 克隆或构建）：

```sh
dsh plugin --profile web add https://github.com/Wjc41164404/dsh-side-questions/releases/download/v1.2.1/dsh-side-questions-1.2.1.tgz
```

## 服务端路由

插件在宿主上注册 `/api/plugin/side-questions/*` 端点：

- `/api/plugin/side-questions/create`
- `/api/plugin/side-questions/list`
- `/api/plugin/side-questions/forget`
- `/api/plugin/side-questions/clear`
- `/api/plugin/side-questions/models`
- `/api/plugin/side-questions/select-model`

## 许可证

[MIT](LICENSE)
