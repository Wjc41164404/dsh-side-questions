# dsh-side-questions

English | [中文](README.zh.md)

Multi-window side conversations and sidebar task bar for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`), inspired by Antigravity and Qoder. Branch off completed turns or active streaming output into tabs, split views, or floating windows without interrupting the main conversation.

## Features

- **Selection-to-Sidebar Ask**: Select any text in the main conversation (completed replies, active streaming output, code blocks, reasoning blocks, user turns, or tool output) to bring up a floating bar with **Ask in Sidebar**, native **Quote**, **Quote to Side**, and **Split**.
- **Multi-Window Opening Modes**:
  - Header capsule (`Side Chat` + dropdown task bar) to manage open side conversations and open new ones as **Tabs**, **Split View**, or **Floating Windows**.
  - Right sidebar `+` menu (`New Side Question`) and tab context menu (`New Side Question Tab`, `Split New Side Question`, `Float New Side Question`).
  - Global shortcut `Ctrl+Shift+L` (`Cmd+Shift+L` on macOS) to open a side conversation with the current text selection pre-filled.
- **Full Model & Thinking Effort Switching**:
  - Draft composer includes a searchable provider/model picker, image capability badge, thinking effort selector, and image attachments (file picker, paste, drag-and-drop).
  - Active side-conversation view preserves per-chat model selection across turns and cold subagent resumes (`agent/created`).
- **Live Streaming & Cold History Support**:
  - Captures unsettled events and active frontend output as `liveContext` before `turn/end`, plus an explicit **Capture Live Output** action.
  - Automatically wakes cold parent sessions via `sessionController.resolveAgent` when branching from historical sessions.
- **Idempotent Draft Persistence**:
  - Per-tab draft persistence survives page reloads and retries without duplicating child subagents.

## Installation

### DSH Desktop / dsh-market

Install directly from **Plugins → Plugin Market** in DSH by searching for `dsh-side-questions`, or add from the repository tarball release.

### DSH CLI

```sh
dsh plugin --profile web add github:Wjc41164404/dsh-side-questions
```

Or install from the prebuilt release tarball (no git clone or build step required):

```sh
dsh plugin --profile web add https://github.com/Wjc41164404/dsh-side-questions/releases/download/v1.2.1/dsh-side-questions-1.2.1.tgz
```

## Host Routes

The plugin registers host endpoints under `/api/plugin/side-questions/*`:

- `/api/plugin/side-questions/create`
- `/api/plugin/side-questions/list`
- `/api/plugin/side-questions/forget`
- `/api/plugin/side-questions/clear`
- `/api/plugin/side-questions/models`
- `/api/plugin/side-questions/select-model`

## License

[MIT](LICENSE)
