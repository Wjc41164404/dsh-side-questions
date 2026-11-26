# Side Questions 验证记录

更新：2026-11-26（v1.2.1 图片模态诊断、结构化错误码与全中文界面升级）

## 本次升级内容

- **排查并修复截图报错（`MODEL_DOES_NOT_SUPPORT_IMAGES`）**：
  - 根因：`cordis.patch.yml` 中 `xingchi`（`gpt-6.1-sol`）未声明 `defaultInput: [text, image]`，导致 DSH 将该模型标记为纯文本；带图片发送侧边对话时触发 `dsh-subagent` 抛出 `MODEL_DOES_NOT_SUPPORT_IMAGES`，此前后端笼统返回 `502`，前端显示泛化失败提示。
  - 修复（`index.js` + `client.js`）：`/models` 目录显式返回 `supportsImage` 标记（界面增加“视觉”标签）；带图选择纯文本模型时输入框上方即时给出非阻塞提示；`/create` 前置能力预检并把 `MODEL_DOES_NOT_SUPPORT_IMAGES` / `ACTIVATION_LIMIT_REACHED` / `SubagentDepthError` 映射为清晰的结构化报错，避免无效子代理创建回滚。
- **全中文界面**：
  - 在 `client.js` 注册完整 `zh` 中文词典与 `en` 英文词典（`ctx.locale.register(NS, { zh, en })`），涵盖顶部按钮、侧边任务栏、划选气泡、模型与思考强度选择器、图片提示与所有报错文案。

## 自动化单测与语法验证

使用 DSH 内置 Node (`D:\tools\DSH NEXT\resources\runtime\x64\primary-runtime\dependencies\node\bin\node.exe`) 运行：

- `node --check index.js` / `client.js`：通过。
- JSON 格式校验（`package.json`、`locale/en.json`、`locale/zh.json`）：通过。
- `node --test --test-reporter=spec test/host.test.mjs`：12 tests / 12 pass / 0 fail。
- `node --test --test-reporter=spec test/client.test.mjs`：36 tests / 36 pass / 0 fail。
