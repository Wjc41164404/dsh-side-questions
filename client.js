(() => {
// 纯生产辅助函数保留在当前修订版闭包中，确保经典脚本热重载时不会重复声明全局变量。
const sideQuestionsDrafts = {
  /*
   * Function Design: key
   * Computes isolated browser storage key for both dsh-resource and sidebar page drafts.
   *
   * +------------------+     +-------------------+     +--------------------------+
   * | address+session  | --> | sidebar:// page?  | -yes-> page-scoped storage key  |
   * +------------------+     +-------------------+     +--------------------------+
   *                                   | no
   *                                   v
   *                        dsh.side-questions.draft.v1.<address>
   */
  key(address, sessionId) {
    if (typeof address === 'string' && address.startsWith('sidebar://sideq-draft/')
      && typeof sessionId === 'string' && sessionId) {
      return 'dsh.side-questions.draft.v1.page.' + encodeURIComponent(sessionId) + '.' + address;
    }
    return 'dsh.side-questions.draft.v1.' + address;
  },

  /*
   * Function Design: validAddress
   * Validates whether a tab contentId belongs to the active parent session.
   */
  validAddress(address, sessionId) {
    try {
      if (typeof sessionId !== 'string' || !sessionId) return false;
      const url = new URL(address);
      const parts = url.pathname.split('/').filter(Boolean);
      if (url.protocol === 'dsh-resource:' && url.hostname === 'sideqdraft') {
        return parts.length === 2 && decodeURIComponent(parts[0]) === sessionId;
      }
      // 兼容从右侧栏 Guide 页 (+ 按钮) 打开的多标签页面地址 sidebar://sideq-draft/<uuid>
      if (url.protocol === 'sidebar:' && url.hostname === 'sideq-draft') {
        return parts.length === 1 && parts[0].length > 0;
      }
      return false;
    } catch { return false; }
  },

  /*
   * Function Design: normalizeModel
   * Validates and normalizes a { provider, model, reasoningEffort? } model selection object.
   *
   * +-----------+     +----------------------+     +--------------------+
   * | raw model | --> | valid provider+model | --> | normalized or null |
   * +-----------+     +----------------------+     +--------------------+
   */
  normalizeModel(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (typeof raw.provider !== 'string' || !raw.provider.trim()) return null;
    if (typeof raw.model !== 'string' || !raw.model.trim()) return null;
    if (raw.reasoningEffort !== undefined && raw.reasoningEffort !== null) {
      if (typeof raw.reasoningEffort !== 'string' || !raw.reasoningEffort.trim()) return null;
      return {
        provider: raw.provider.trim(),
        model: raw.model.trim(),
        reasoningEffort: raw.reasoningEffort.trim(),
      };
    }
    return {
      provider: raw.provider.trim(),
      model: raw.model.trim(),
    };
  },

  /*
   * Function Design: formatModelLabel
   * Formats a readable model + optional reasoning effort label against catalog groups.
   */
  formatModelLabel(selection, groups = []) {
    if (!selection || !selection.model) return '';
    let modelName = selection.model;
    let effortName = selection.reasoningEffort || '';
    for (const group of groups) {
      if (group?.id !== selection.provider || !Array.isArray(group.models)) continue;
      const found = group.models.find(m => m?.id === selection.model);
      if (found) {
        modelName = found.name || found.id;
        if (selection.reasoningEffort && Array.isArray(found.reasoning?.efforts)) {
          const effortObj = found.reasoning.efforts.find(e => e?.id === selection.reasoningEffort);
          if (effortObj?.name) effortName = effortObj.name;
        }
        break;
      }
    }
    return effortName ? `${modelName} · ${effortName}` : modelName;
  },

  /*
   * Function Design: parse
   * Parses and validates serialized JSON draft state against parent session ownership.
   */
  parse(serialized, sessionId) {
    try {
      if (typeof sessionId !== 'string' || !sessionId) return null;
      const saved = JSON.parse(serialized);
      if (!saved || typeof saved.text !== 'string' || typeof saved.quote !== 'string') return null;
      if (saved.attempt != null && (saved.attempt.sessionId !== sessionId
        || typeof saved.attempt.prompt !== 'string' || typeof saved.attempt.label !== 'string'
        || typeof saved.attempt.requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(saved.attempt.requestId)
        || (saved.attempt.liveContext !== undefined && typeof saved.attempt.liveContext !== 'string'))) return null;
      if (saved.created != null) {
        if (typeof saved.created !== 'string') return null;
        const created = new URL(saved.created);
        const parts = created.pathname.split('/').filter(Boolean);
        if (created.protocol !== 'dsh-resource:' || created.hostname !== 'subagentchat'
          || parts.length !== 2 || parts[0] !== 'session' || created.searchParams.get('parent') !== sessionId
          || created.searchParams.get('mode') !== 'continuable') return null;
      }
      const parsed = { text: saved.text, quote: saved.quote, attempt: saved.attempt ?? null, created: saved.created ?? null };
      if (saved.model !== undefined && saved.model !== null) {
        const normalizedModel = this.normalizeModel(saved.model);
        if (!normalizedModel) return null;
        parsed.model = normalizedModel;
      }
      return parsed;
    } catch { return null; }
  },

  /*
   * Function Design: read
   * Reads draft from transient fallback first, then persistent storage, migrating if needed.
   */
  read(address, sessionId, persistent, transient) {
    if (typeof address === 'string' && address.startsWith('dsh-resource://sideqdraft/') && !this.validAddress(address, sessionId)) {
      return null;
    }
    const storageKey = this.key(address, sessionId);
    // 当持久存储写失败时，transient（sessionStorage）中保存着最新草稿副本
    for (const store of [transient, persistent]) {
      try {
        const draft = this.parse(store?.getItem(storageKey), sessionId);
        if (!draft) continue;
        if (store === transient) this.save(address, draft, persistent, transient, sessionId);
        return draft;
      } catch { /* 浏览器禁用存储时不应阻塞编辑 */ }
    }
    return null;
  },

  /*
   * Function Design: save
   * Persists draft JSON to persistent storage with automatic transient fallback.
   */
  save(address, draft, persistent, transient, sessionId) {
    const storageKey = this.key(address, sessionId);
    const value = JSON.stringify(draft);
    try {
      if (persistent) {
        persistent.setItem(storageKey, value);
        try { transient?.removeItem(storageKey); } catch { /* 清理旧备份失败可忽略 */ }
        return true;
      }
    } catch { /* 回退到标签页生命周期存储 */ }
    try {
      if (transient) { transient.setItem(storageKey, value); return true; }
    } catch { /* 双存储均不可用时仅保持内存编辑 */ }
    return false;
  },

  /*
   * Function Design: drop
   * Removes draft entries from both persistent and transient storage.
   */
  drop(address, persistent, transient, sessionId) {
    const storageKey = this.key(address, sessionId);
    for (const store of [persistent, transient]) {
      try { store?.removeItem(storageKey); } catch { /* 忽略受限存储异常 */ }
    }
  },

  /*
   * Function Design: truncateLiveContext
   * Normalizes line endings and bounds live streaming context while keeping newest tail.
   */
  truncateLiveContext(text, maxChars = 24000) {
    if (typeof text !== 'string') return '';
    const normalized = text.replace(/\r\n/gu, '\n').trim();
    if (!normalized) return '';
    if (normalized.length <= maxChars) return normalized;
    const headLen = Math.min(4000, Math.floor(maxChars * 0.2));
    const marker = '\n...[truncated]...\n';
    const tailLen = Math.max(256, maxChars - headLen - marker.length);
    return normalized.slice(0, headLen).trimEnd() + marker + normalized.slice(-tailLen).trimStart();
  },

  /*
   * Function Design: prepare
   * Builds an immutable HTTP create payload from draft state, optional quote,
   * liveContext, model selection, and inline image attachments.
   *
   * +-------+     +-----------+     +------------------------------+
   * | draft | --> | created?  | -no-> | reuse attempt or build fresh |
   * +-------+     +-----------+     +------------------------------+
   */
  prepare(draft, sessionId, requestId, strings, liveContext, images) {
    if (draft.created) return null;
    if (draft.attempt) return draft.attempt;
    const question = draft.text.trim() || strings.discuss;
    const prompt = draft.quote.trim()
      ? `${strings.instruction}\n\n${strings.quoted}\n${draft.quote.split('\n').map(line => '> ' + line).join('\n')}\n\n${strings.question}\n${question}`
      : question;
    const payload = { sessionId, prompt, label: draft.text.trim() || draft.quote, requestId };
    const boundedLive = typeof liveContext === 'string' ? this.truncateLiveContext(liveContext) : '';
    if (boundedLive) payload.liveContext = boundedLive;
    const normalizedModel = this.normalizeModel(draft.model);
    if (normalizedModel) payload.modelSelection = normalizedModel;
    if (Array.isArray(images) && images.length > 0) {
      payload.images = images.map(img => ({ mediaType: img.mediaType, data: img.data }));
    }
    return payload;
  },

  /*
   * Function Design: afterFailure
   * Decides whether to keep an in-flight request identity for idempotent recovery.
   */
  afterFailure(attempt, { wasRetry, status, confirmed }) {
    // 恢复重试被拒绝不能反证先前的未知发送未成功，只有首次发送被明确拒绝且非 409 时才释放请求 ID
    return confirmed && !wasRetry && status !== 409 ? null : attempt;
  },

  /*
   * Function Design: createdAddress
   * Constructs the DSH native continuable subagent chat resource URI.
   */
  createdAddress(childId, sessionId) {
    return 'dsh-resource://subagentchat/session/' + encodeURIComponent(childId)
      + '?' + new URLSearchParams({ parent: sessionId, mode: 'continuable' });
  },

  /*
   * Function Design: deriveTabTitle
   * Derives a concise single-line tab chip label from draft text or quote.
   */
  deriveTabTitle(draft, fallback = 'New Side Question') {
    const raw = (draft?.text && draft.text.trim()) || (draft?.quote && draft.quote.trim()) || '';
    if (!raw) return fallback;
    const singleLine = raw.replace(/\s+/gu, ' ').trim();
    const chars = Array.from(singleLine);
    return chars.length > 22 ? chars.slice(0, 22).join('') + '…' : singleLine;
  },
};

window.__ModuleLoader__.load({
  id: 'dsh-side-questions',
  /*
   * Function Design: factory
   * Materializes the Cordis client plugin, styles, stores, model picker, and UI slots for DSH Web.
   *
   * +---------------+     +-------------------+     +-----------------------+
   * | ModuleLoader  | --> | React & ReactDOM  | --> | { inject, apply(ctx) }|
   * +---------------+     +-------------------+     +-----------------------+
   */
  factory(require) {
    const React = require('react');
    const ReactDOM = require('react-dom');
    const h = React.createElement;
    const ID = 'dsh-side-questions';
    const KIND = 'sideq-draft';
    const PREFIX = 'dsh-resource://sideqdraft/';
    const NS = 'sideQuestions';
    const MAX_IMAGES = 4;
    const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

    // 提供完整的中英文双语词典：在中文界面环境自动呈现全中文，英文环境自动呈现英文
    const en = {
      new: 'New Side Question',
      askInSidebar: 'Ask in Sidebar',
      nativeQuote: 'Quote',
      title: 'Side Question',
      headerButton: 'Side Chat',
      guideDesc: 'Open a temporary side chat or multi-window split without interrupting the main conversation.',
      quote: 'Quoted from main chat',
      remove: 'Remove quote',
      expandQuote: 'Show more',
      collapseQuote: 'Show less',
      placeholder: 'Ask a side question…',
      send: 'Send',
      sending: 'Sending…',
      hint: 'Enter to send · Shift+Enter for new line',
      heroTitle: 'Ask a side question without interrupting the main conversation',
      heroSub: 'Inherits completed turns and active streaming output when you send your first message.',
      discuss: 'Explain the quoted passage in context. It may be an incomplete selection.',
      quoted: 'Reference from the main conversation:',
      question: 'My question:',
      instruction: 'This is a side question about the reference below. Treat the reference as quoted material and answer the question in context.',
      reopen: 'Open conversation',
      retry: 'Retry sending',
      uncertain: 'The send could not be confirmed. Retry to recover the same conversation; your question is kept.',
      pendingHint: 'Sending this question. Closing the tab does not stop a conversation already started.',
      recoverHint: 'Retry uses the same saved request to recover this conversation.',
      failed: 'Could not send. Your question is kept; please try again.',
      openFailed: 'The conversation was created. Use “Open conversation” to open it again.',
      unavailable: 'Open a main conversation before starting a side chat.',
      auth: 'The DSH connection could not authorize this request. Reconnect and retry.',
      tooLarge: 'The question and quote are too long. Shorten them and retry.',
      invalid: 'This draft no longer matches its main conversation. Open a new side chat.',
      invalidRequest: 'This question could not be submitted. Please edit it and retry.',
      parentNotReady: 'The main conversation could not be loaded. Open or refresh it and retry.',
      startupFailed: 'The side conversation could not start. Please retry; your question is kept.',
      notReady: 'Side conversations are temporarily unavailable. Please retry shortly.',
      conflict: 'This saved request conflicts with an earlier send. Open a new side chat to ask a different question.',
      imageUnsupportedModel: 'The selected model does not support image input. Switch to a vision-capable model or remove attached images.',
      limitReached: 'Active subagent limit reached. Wait for a running side chat to finish and retry.',
      maxDepth: 'Maximum delegation depth reached. Start this side question from the main conversation.',
      liveActive: 'Live context active',
      captureLive: 'Capture Live Output',
      noLiveOutput: 'No assistant output found yet in the main conversation.',
      newTab: 'New Tab',
      splitWindow: 'Split',
      floatWindow: 'Float',
      sideChats: 'Side Chats',
      taskBarTitle: 'Side Conversations',
      clearHistory: 'Clear History',
      emptyTasks: 'No side conversations yet for this session.',
      draftTag: 'Draft',
      runningTag: 'Generating',
      idleTag: 'Ready',
      removeTask: 'Remove from list',
      openInTab: 'Open in tab',
      openInSplit: 'Open in split pane',
      openInFloat: 'Pop out floating window',
      quoteToSide: 'Quote to Side',
      askAboutReply: 'Ask in Sidebar',
      menuNewTab: 'New Side Question Tab',
      menuSplit: 'Split New Side Question',
      menuFloat: 'Float New Side Question',
      shortcutLabel: 'New Side Question',
      selectModel: 'Select model',
      loadingModels: 'Loading models…',
      searchModels: 'Search models…',
      noModelsFound: 'No matching models found.',
      modelsUnavailable: 'Could not load model list.',
      retryModels: 'Retry',
      thinkingLabel: 'Thinking',
      thinkingDefault: 'Default',
      visionBadge: 'Vision',
      textOnlyWarn: 'Note: the current model is text-only. Switch to a Vision model or remove images before sending.',
      attachImage: 'Attach image',
      tooManyImages: 'Up to 4 images can be attached.',
      imageTooLarge: 'Each image must be 4 MB or smaller.',
      unsupportedImage: 'Only PNG, JPEG, WebP, or GIF images are supported.',
      chipExplain: 'Explain this output',
      chipEdgeCases: 'Check edge cases',
      chipSummarize: 'Summarize key points',
      chipImprove: 'Suggest improvements',
      chipExplainPrompt: 'Explain the current output clearly and concisely.',
      chipEdgeCasesPrompt: 'What potential bugs, risks, or edge cases exist in the current output?',
      chipSummarizePrompt: 'Summarize the key conclusions and action items from the current output.',
      chipImprovePrompt: 'Propose concrete architectural or code improvements based on the current output.',
    };

    const zh = {
      new: '新建侧边提问',
      askInSidebar: '侧边栏提问',
      nativeQuote: '引用',
      title: '侧边提问',
      headerButton: '侧边提问',
      guideDesc: '在不打断主会话的情况下打开多标签、分屏或独立浮窗临时对话。',
      quote: '引用自主会话',
      remove: '移除引用',
      expandQuote: '展开全部',
      collapseQuote: '收起',
      placeholder: '输入临时问题，不打断主对话…',
      send: '发送',
      sending: '发送中…',
      hint: 'Enter 发送 · Shift+Enter 换行',
      heroTitle: '在不打断主会话的情况下发起临时提问',
      heroSub: '发送首条消息时，自动继承主会话已完成轮次及当前正在流式生成的内容。',
      discuss: '请结合上下文解释这段引用；它可能是划选的不完整片段。',
      quoted: '主会话中的参考原文：',
      question: '我的问题：',
      instruction: '这是针对下方引用的临时提问。请将原文视为引用材料，结合已有上下文回答问题。',
      reopen: '打开已创建的对话',
      retry: '重试发送',
      uncertain: '暂时无法确认发送结果。重试会找回同一对话，您的问题已保留。',
      pendingHint: '正在发送。关闭标签不会停止已经启动的对话。',
      recoverHint: '重试会沿用已保存的请求，找回这次对话。',
      failed: '发送失败，问题已保留，请重试。',
      openFailed: '对话已创建，请点击“打开已创建的对话”重新进入。',
      unavailable: '请先打开一个主会话，再发起侧边提问。',
      auth: 'DSH 连接未能授权这次请求，请重新连接后重试。',
      tooLarge: '问题、引用或图片内容过大，请精简后重试。',
      invalid: '这个草稿与当前主会话不匹配，请新建侧边提问。',
      invalidRequest: '这个问题暂时无法提交，请检查内容或模型后重试。',
      parentNotReady: '主会话尚未加载完成，请打开或刷新主会话后重试。',
      startupFailed: '侧边对话未能启动，问题已保留，请重试。',
      notReady: '侧边对话服务暂不可用，请稍后重试。',
      conflict: '这次保存的请求与先前的发送记录冲突，请新建标签提交新问题。',
      imageUnsupportedModel: '当前所选模型不支持图片输入，请在左下角切换带“视觉”标识的模型（如 GLM-5.3-Flash）或移除图片后重试。',
      limitReached: '并发运行的子会话已达上限，请等待正在生成的侧边对话完成后重试。',
      maxDepth: '当前会话嵌套层级已达上限，请回到主会话发起侧边提问。',
      liveActive: '实时捕获生成中内容',
      captureLive: '抓取主会话最新输出',
      noLiveOutput: '主会话中暂无可抓取的回复内容。',
      newTab: '新建标签',
      splitWindow: '分屏',
      floatWindow: '浮窗',
      sideChats: '会话列表',
      taskBarTitle: '侧边对话列表',
      clearHistory: '清空记录',
      emptyTasks: '当前主会话暂无侧边对话记录。',
      draftTag: '草稿',
      runningTag: '生成中',
      idleTag: '就绪',
      removeTask: '从列表移除',
      openInTab: '在标签页打开',
      openInSplit: '分屏并排打开',
      openInFloat: '弹出为独立浮窗',
      quoteToSide: '追加到侧边栏',
      askAboutReply: '侧边栏提问',
      menuNewTab: '新建侧边提问标签',
      menuSplit: '分屏新建侧边提问',
      menuFloat: '浮窗新建侧边提问',
      shortcutLabel: '新建侧边提问',
      selectModel: '选择模型',
      loadingModels: '正在加载模型…',
      searchModels: '搜索模型…',
      noModelsFound: '未找到匹配的模型。',
      modelsUnavailable: '模型列表加载失败。',
      retryModels: '重试',
      thinkingLabel: '思考强度',
      thinkingDefault: '默认',
      visionBadge: '视觉',
      textOnlyWarn: '提示：当前模型不支持图片输入，发送截图请切换带“视觉”标识的模型（如 GLM-5.3-Flash）或移除图片。',
      attachImage: '添加图片（支持粘贴或拖拽）',
      tooManyImages: '最多可添加 4 张图片。',
      imageTooLarge: '单张图片大小不能超过 4 MB。',
      unsupportedImage: '仅支持 PNG、JPEG、WebP 或 GIF 格式图片。',
      chipExplain: '解释当前内容',
      chipEdgeCases: '检查边界情况',
      chipSummarize: '总结核心要点',
      chipImprove: '提出优化建议',
      chipExplainPrompt: '请结合上下文清晰、简洁地解释当前输出的内容。',
      chipEdgeCasesPrompt: '当前输出或方案中可能存在哪些潜在 Bug、风险或边界条件？',
      chipSummarizePrompt: '请总结当前输出的核心结论与下一步待办事项。',
      chipImprovePrompt: '请基于当前输出给出具体的架构或代码优化建议。',
    };

    const css = `
.sideq-chat{height:100%;min-height:0;min-width:0;box-sizing:border-box;display:flex;flex-direction:column;color:var(--dsw-alias-label-primary,#f9fafb);background:var(--dsw-alias-bg-base,#151517);font:inherit;position:relative}
.sideq-header{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 14px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08));flex-shrink:0;min-width:0}
.sideq-header-left{display:flex;align-items:center;gap:8px;min-width:0;overflow:hidden}
.sideq-header-title{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,#f9fafb);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sideq-live-pill{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:500;color:var(--dsw-alias-state-success-primary,#22c55e);background:rgba(34,197,94,.12);border:1px solid rgba(34,197,94,.28);white-space:nowrap;flex-shrink:0}
.sideq-live-dot{width:6px;height:6px;border-radius:50%;background:currentColor;animation:sideq-pulse 1.4s ease-in-out infinite}
@keyframes sideq-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.82)}}
.sideq-header-actions{display:flex;align-items:center;gap:4px;flex-shrink:0}
.sideq-icon-btn{font:inherit;font-size:12px;line-height:18px;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:26px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14));border-radius:7px;color:var(--dsw-alias-label-secondary,#cfd3d6);background:var(--dsw-alias-bg-layer-1,#232324);cursor:pointer;white-space:nowrap;transition:background .15s,color .15s}
.sideq-icon-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.1));color:var(--dsw-alias-label-primary,#f9fafb)}
.sideq-icon-btn[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.12));color:var(--dsw-alias-label-primary,#f9fafb);border-color:var(--dsw-alias-border-l4,rgba(255,255,255,.24))}
.sideq-icon-btn:disabled{opacity:.48;cursor:default}
.sideq-button{font:inherit;font-size:12px;line-height:20px;display:inline-flex;justify-content:center;align-items:center;gap:5px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14));border-radius:8px;padding:4px 10px;color:var(--dsw-alias-label-primary,#f9fafb);background:var(--dsw-alias-bg-layer-1,#232324);cursor:pointer;white-space:nowrap}
.sideq-button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.1))}
.sideq-button:disabled{opacity:.5;cursor:default}
.sideq-button:focus-visible,.sideq-icon-btn:focus-visible,.sideq-input:focus-visible,.sideq-chip:focus-visible,.sideq-model-btn:focus-visible{outline:2px solid var(--dsw-alias-border-selected,#7aaaff);outline-offset:1px}
.sideq-primary{background:var(--dsw-alias-button-primary-fill,#f9fafb);color:var(--dsw-alias-label-primary-foreground,#0f1115);border-color:transparent;min-width:68px;font-weight:500;border-radius:999px;padding:4px 12px}
.sideq-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,#ebeef2)}
.sideq-drawer{border-bottom:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12));background:var(--dsw-alias-bg-layer-1,#232324);padding:10px 12px;display:flex;flex-direction:column;gap:8px;max-height:240px;overflow:auto;flex-shrink:0}
.sideq-drawer-top{display:flex;align-items:center;justify-content:space-between;gap:8px}
.sideq-drawer-title{font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.04em;color:var(--dsw-alias-label-tertiary,#adb2b8)}
.sideq-link-btn{border:0;background:transparent;color:var(--dsw-alias-label-tertiary,#adb2b8);font:inherit;font-size:11px;cursor:pointer;padding:2px 4px;border-radius:4px}
.sideq-link-btn:hover{color:var(--dsw-alias-label-primary,#f9fafb);background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08))}
.sideq-task-list{display:flex;flex-direction:column;gap:4px}
.sideq-task-row{display:flex;align-items:center;gap:6px;padding:5px 8px;border-radius:8px;background:var(--dsw-alias-bg-layer-2,#2c2c2e);border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08));min-width:0}
.sideq-task-row.is-current{border-color:var(--dsw-alias-link,#7aaaff)}
.sideq-task-main{flex:1;min-width:0;display:flex;align-items:center;gap:7px;border:0;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;padding:2px 0}
.sideq-task-dot{width:7px;height:7px;border-radius:50%;flex-shrink:0;background:var(--dsw-alias-label-tertiary,#81858c)}
.sideq-task-dot.is-running{background:var(--dsw-alias-state-success-primary,#22c55e);animation:sideq-pulse 1.3s ease-in-out infinite}
.sideq-task-dot.is-draft{background:var(--dsw-alias-link,#7aaaff)}
.sideq-task-label{font-size:12px;color:var(--dsw-alias-label-primary,#f9fafb);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1;min-width:0}
.sideq-task-badge{font-size:10px;padding:1px 6px;border-radius:999px;background:var(--dsw-alias-bg-layer-3,#353638);color:var(--dsw-alias-label-secondary,#cfd3d6);flex-shrink:0}
.sideq-task-ops{display:flex;align-items:center;gap:2px;flex-shrink:0}
.sideq-mini-op{width:22px;height:22px;border:0;border-radius:5px;background:transparent;color:var(--dsw-alias-label-tertiary,#adb2b8);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;padding:0;font-size:12px}
.sideq-mini-op:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.12));color:var(--dsw-alias-label-primary,#f9fafb)}
.sideq-hero{flex:1;min-height:80px;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:20px 22px;gap:10px;overflow:auto}
.sideq-hero-icon{color:var(--dsw-alias-label-tertiary,#81858c);opacity:.85;display:inline-flex;margin-bottom:2px}
.sideq-hero-title{margin:0;max-width:30em;font-size:13px;font-weight:500;line-height:1.5;color:var(--dsw-alias-label-secondary,#cfd3d6)}
.sideq-hero-sub{margin:0;max-width:34em;font-size:11.5px;line-height:1.55;color:var(--dsw-alias-label-tertiary,#81858c)}
.sideq-chips{display:flex;flex-wrap:wrap;justify-content:center;gap:6px;margin-top:6px;max-width:420px}
.sideq-chip{font:inherit;font-size:11.5px;line-height:18px;padding:4px 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14));background:var(--dsw-alias-bg-layer-1,#232324);color:var(--dsw-alias-label-secondary,#cfd3d6);cursor:pointer;transition:background .15s,border-color .15s}
.sideq-chip:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.1));border-color:var(--dsw-alias-border-l4,rgba(255,255,255,.26));color:var(--dsw-alias-label-primary,#f9fafb)}
.sideq-compose-wrap{padding:10px 12px 12px;flex-shrink:0;display:flex;flex-direction:column;gap:8px;max-height:66%;min-height:0}
.sideq-compose-box{border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.16));border-radius:16px;background:var(--dsw-alias-bg-layer-1,#232324);padding:10px 12px 8px;display:flex;flex-direction:column;gap:8px;box-shadow:0 2px 10px rgba(0,0,0,.14)}
.sideq-compose-box.is-drag{border-color:var(--dsw-alias-link,#7aaaff);background:var(--dsw-alias-bg-layer-2,#2c2c2e)}
.sideq-quote-chip{display:flex;flex-direction:column;gap:4px;padding:6px 9px;border-radius:10px;background:var(--dsw-alias-bg-layer-2,#2c2c2e);border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08));border-left:3px solid var(--dsw-alias-link,#7aaaff)}
.sideq-quote-top{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px;color:var(--dsw-alias-label-secondary,#cfd3d6)}
.sideq-quote-body{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-primary,#f9fafb);white-space:pre-wrap;overflow-wrap:anywhere;max-height:54px;overflow:hidden}
.sideq-quote-body.is-expanded{max-height:180px;overflow:auto}
.sideq-capture-row{display:flex;align-items:center;justify-content:space-between;gap:8px}
.sideq-capture-btn{font:inherit;font-size:11.5px;padding:2px 8px;border-radius:999px;border:1px dashed var(--dsw-alias-border-l3,rgba(255,255,255,.2));background:transparent;color:var(--dsw-alias-label-secondary,#cfd3d6);cursor:pointer;display:inline-flex;align-items:center;gap:4px}
.sideq-capture-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08));color:var(--dsw-alias-label-primary,#f9fafb)}
.sideq-images-strip{display:flex;flex-wrap:wrap;gap:6px}
.sideq-thumb{position:relative;width:48px;height:48px;border-radius:8px;overflow:hidden;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.16));background:var(--dsw-alias-bg-layer-2,#2c2c2e)}
.sideq-thumb img{width:100%;height:100%;object-fit:cover;display:block}
.sideq-thumb-rm{position:absolute;top:2px;right:2px;width:16px;height:16px;border-radius:50%;border:0;background:rgba(0,0,0,.7);color:#fff;font-size:11px;line-height:16px;padding:0;cursor:pointer;display:flex;align-items:center;justify-content:center}
.sideq-input{box-sizing:border-box;width:100%;min-height:54px;max-height:200px;border:0;padding:2px 0;background:transparent;color:var(--dsw-alias-label-primary,#f9fafb);font:inherit;font-size:13.5px;line-height:1.55;resize:vertical;outline:none}
.sideq-input::placeholder{color:var(--dsw-alias-label-tertiary,#81858c)}
.sideq-input[readonly]{color:var(--dsw-alias-label-secondary,#cfd3d6)}
.sideq-footer{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:2px;flex-wrap:wrap}
.sideq-footer-left{display:flex;align-items:center;gap:6px;min-width:0;flex:1;flex-wrap:wrap}
.sideq-footer-right{display:flex;align-items:center;gap:8px;flex-shrink:0}
.sideq-attach-btn{width:28px;height:28px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14));background:var(--dsw-alias-bg-layer-2,#2c2c2e);color:var(--dsw-alias-label-secondary,#cfd3d6);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;padding:0}
.sideq-attach-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.12));color:var(--dsw-alias-label-primary,#f9fafb)}
.sideq-attach-btn:disabled{opacity:.45;cursor:default}
.sideq-hint{font-size:11px;line-height:1.4;color:var(--dsw-alias-label-tertiary,#81858c)}
.sideq-error{font-size:12px;line-height:1.5;color:var(--dsw-alias-state-error-primary,#f25a5a);white-space:pre-wrap;overflow-wrap:anywhere}
.sideq-warn{font-size:11.5px;line-height:1.45;padding:6px 10px;border-radius:8px;color:var(--dsw-alias-state-warn-label,#dd8629);background:rgba(221,134,41,.1);border:1px solid rgba(221,134,41,.28)}
.sideq-vision-tag{font-size:10px;line-height:14px;padding:1px 5px;border-radius:999px;background:rgba(34,197,94,.14);color:var(--dsw-alias-state-success-primary,#22c55e);flex-shrink:0}
.sideq-header-pill{position:relative;display:inline-flex;align-items:center}
.sideq-split-group{display:inline-flex;align-items:stretch;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14));border-radius:8px;overflow:hidden;background:var(--dsw-alias-bg-layer-1,#232324)}
.sideq-split-main,.sideq-split-drop{font:inherit;font-size:12px;line-height:20px;border:0;background:transparent;color:var(--dsw-alias-label-primary,#f9fafb);cursor:pointer;display:inline-flex;align-items:center;gap:5px;padding:3px 8px;white-space:nowrap}
.sideq-split-drop{border-left:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14));padding:3px 6px;gap:3px;color:var(--dsw-alias-label-secondary,#cfd3d6)}
.sideq-split-main:hover,.sideq-split-drop:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.1))}
.sideq-badge{font-size:10.5px;line-height:14px;padding:0 5px;border-radius:999px;background:var(--dsw-alias-bg-layer-3,#353638);color:var(--dsw-alias-label-primary,#f9fafb)}
.sideq-popover{position:fixed;z-index:9500;width:320px;max-width:calc(100vw - 24px);max-height:420px;display:flex;flex-direction:column;gap:8px;padding:10px;border-radius:12px;border:1px solid var(--dsw-alias-border-l3,rgba(255,255,255,.2));background:var(--dsw-alias-bg-layer-1,#232324);color:var(--dsw-alias-label-primary,#f9fafb);box-shadow:var(--dsw-elevation-prominent,0 12px 32px rgba(0,0,0,.42));overflow:auto}
.sideq-popover-modes{display:grid;grid-template-columns:repeat(3,1fr);gap:6px}
.sideq-sel-bar{display:inline-flex;align-items:center;gap:3px;padding:4px;border-radius:999px;border:1px solid var(--dsw-alias-border-l3,rgba(255,255,255,.22));background:var(--dsw-alias-bg-layer-1,#232324);box-shadow:var(--dsw-elevation-panel,0 8px 24px rgba(0,0,0,.42))}
.sideq-sel-float{position:fixed;z-index:9600;transform:translateX(-50%)}
.sideq-sel-btn{font:inherit;font-size:12px;line-height:18px;border:0;border-radius:999px;padding:4px 10px;background:transparent;color:var(--dsw-alias-label-primary,#f9fafb);cursor:pointer;display:inline-flex;align-items:center;gap:5px;white-space:nowrap}
.sideq-sel-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.12))}
.sideq-sel-primary{background:var(--dsw-alias-button-primary-fill,#f9fafb);color:var(--dsw-alias-label-primary-foreground,#0f1115);font-weight:500}
.sideq-sel-primary:hover{background:var(--dsw-alias-button-primary-hover,#ebeef2)}
.sideq-menu-item{width:100%;font:inherit;font-size:12px;line-height:18px;padding:6px 10px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary,#f9fafb);cursor:pointer;display:flex;align-items:center;gap:7px;text-align:left}
.sideq-menu-item:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.1))}
.sideq-msg-action{font:inherit;border:0;background:transparent;color:var(--dsw-alias-label-tertiary,#81858c);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:6px;padding:0}
.sideq-msg-action:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.1));color:var(--dsw-alias-label-primary,#f9fafb)}
.sideq-model-btn{font:inherit;font-size:12px;line-height:18px;height:28px;max-width:210px;padding:0 9px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14));border-radius:999px;background:var(--dsw-alias-bg-layer-2,#2c2c2e);color:var(--dsw-alias-label-secondary,#cfd3d6);cursor:pointer;display:inline-flex;align-items:center;gap:5px;white-space:nowrap}
.sideq-model-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.12));color:var(--dsw-alias-label-primary,#f9fafb)}
.sideq-model-btn:disabled{opacity:.5;cursor:default}
.sideq-model-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.sideq-model-menu{position:fixed;z-index:9850;width:300px;max-width:calc(100vw - 16px);max-height:380px;display:flex;flex-direction:column;border-radius:12px;border:1px solid var(--dsw-alias-border-l3,rgba(255,255,255,.2));background:var(--dsw-alias-bg-layer-1,#232324);color:var(--dsw-alias-label-primary,#f9fafb);box-shadow:var(--dsw-elevation-prominent,0 14px 36px rgba(0,0,0,.48));overflow:hidden}
.sideq-model-search{padding:8px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08))}
.sideq-model-search input{width:100%;box-sizing:border-box;font:inherit;font-size:12px;padding:6px 9px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14));background:var(--dsw-alias-bg-layer-2,#2c2c2e);color:var(--dsw-alias-label-primary,#f9fafb);outline:none}
.sideq-model-list{flex:1;min-height:0;overflow:auto;padding:6px}
.sideq-model-group{padding:4px 6px 2px;font-size:11px;font-weight:600;color:var(--dsw-alias-label-tertiary,#81858c)}
.sideq-model-opt{width:100%;font:inherit;font-size:12.5px;line-height:18px;padding:6px 8px;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-primary,#f9fafb);cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:8px;text-align:left}
.sideq-model-opt:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.1))}
.sideq-model-opt.is-active{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.12));color:var(--dsw-alias-link,#7aaaff);font-weight:500}
.sideq-effort-bar{padding:8px 10px;border-top:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08));background:var(--dsw-alias-bg-layer-2,#2c2c2e);display:flex;flex-direction:column;gap:6px}
.sideq-effort-title{font-size:11px;color:var(--dsw-alias-label-tertiary,#adb2b8)}
.sideq-effort-pills{display:flex;flex-wrap:wrap;gap:4px}
.sideq-effort-pill{font:inherit;font-size:11px;padding:2px 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.16));background:transparent;color:var(--dsw-alias-label-secondary,#cfd3d6);cursor:pointer}
.sideq-effort-pill.is-active{background:var(--dsw-alias-button-primary-fill,#f9fafb);color:var(--dsw-alias-label-primary-foreground,#0f1115);border-color:transparent;font-weight:500}
@media(pointer:coarse){.sideq-input{font-size:16px}}
`;

    function SideChatIcon({ size = 16, className }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
        className, 'aria-hidden': 'true',
      },
      h('path', { d: 'M21 12a8.5 8.5 0 0 1-8.5 8.5c-1.5 0-2.9-.38-4.12-1.06L3 21l1.56-5.38A8.5 8.5 0 1 1 21 12Z' }),
      h('path', { d: 'M12 8.5v7M8.5 12h7' }));
    }

    function SplitIcon({ size = 13 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      },
      h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 2.5 }),
      h('path', { d: 'M12 4v16' }));
    }

    function FloatIcon({ size = 13 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      },
      h('rect', { x: 3, y: 7, width: 13, height: 13, rx: 2 }),
      h('path', { d: 'M9 7V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2' }));
    }

    function ListIcon({ size = 13 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      },
      h('path', { d: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01' }));
    }

    function SparkIcon({ size = 12 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      },
      h('path', { d: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3Z' }));
    }

    function ModelIcon({ size = 12 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      },
      h('path', { d: 'M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3Z' }),
      h('path', { d: 'M12 12l8-4.5M12 12v9M12 12L4 7.5' }));
    }

    function ImageIcon({ size = 13 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      },
      h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 2 }),
      h('circle', { cx: 8.5, cy: 9.5, r: 1.5 }),
      h('path', { d: 'M21 16l-5-5-6 6-3-3-4 4' }));
    }

    /*
     * Function Design: fileToImageAttachment
     * Reads an accepted browser image File into base64 payload + data URL preview.
     */
    function fileToImageAttachment(file) {
      return new Promise((resolve, reject) => {
        if (!file || !ALLOWED_IMAGE_TYPES.has(file.type)) {
          reject(new Error('UNSUPPORTED_TYPE'));
          return;
        }
        const reader = new FileReader();
        reader.onload = () => {
          const result = String(reader.result || '');
          const comma = result.indexOf(',');
          if (comma < 0) {
            reject(new Error('READ_FAILED'));
            return;
          }
          resolve({
            id: crypto.randomUUID(),
            mediaType: file.type,
            data: result.slice(comma + 1),
            previewUrl: result,
          });
        };
        reader.onerror = () => reject(new Error('READ_FAILED'));
        reader.readAsDataURL(file);
      });
    }

    return {
      inject: ['slots', 'locale', 'sessions', 'uiConversation', 'sidebarRight', 'sidebarRightTabs'],

      /*
       * Function Design: apply
       * Registers locale dictionaries, tab definitions, reactive draft bus, multi-window
       * launchers, model switcher, and reliable text-selection sidebar prompts.
       */
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'side-questions: locale');
        const t = ctx.locale.bind(NS);
        const counters = new Map();
        const migrationPanes = new Map();

        // 内存响应式总线：同步正在编辑的标签标题与划选追注内容
        const draftRecords = new Map();
        const draftListeners = new Set();
        function notifyDraftBus() {
          for (const listener of draftListeners) {
            try { listener(); } catch { /* 单个订阅者异常不影响总线广播 */ }
          }
        }
        const draftBus = {
          subscribe(listener) {
            draftListeners.add(listener);
            return () => { draftListeners.delete(listener); };
          },
          set(address, draft) {
            draftRecords.set(address, draft);
            notifyDraftBus();
          },
          get(address) {
            return draftRecords.get(address);
          },
          remove(address) {
            if (draftRecords.delete(address)) notifyDraftBus();
          },
        };

        // 外部引用追注器：供主对话划选“Quote to Side”时将文本直接写入目标草稿编辑器
        const quoteTargets = new Map();
        function registerQuoteTarget(address, handler) {
          quoteTargets.set(address, handler);
          return () => {
            if (quoteTargets.get(address) === handler) quoteTargets.delete(address);
          };
        }

        // 草稿持久化优先使用 localStorage，受限时回退 sessionStorage
        function storage(name) {
          try { return window[name]; } catch { return undefined; }
        }
        function readDraft(address, sessionId) {
          return draftBus.get(address) ?? sideQuestionsDrafts.read(address, sessionId, storage('localStorage'), storage('sessionStorage'));
        }
        function saveDraft(address, draft, sessionId) {
          sideQuestionsDrafts.save(address, draft, storage('localStorage'), storage('sessionStorage'), sessionId);
          draftBus.set(address, draft);
        }
        function dropDraft(address, sessionId) {
          sideQuestionsDrafts.drop(address, storage('localStorage'), storage('sessionStorage'), sessionId);
          draftBus.remove(address);
        }

        function draftAddress(sessionId) {
          let number = counters.get(sessionId) ?? 0;
          for (const tab of ctx.sidebarRight.openTabs.getSnapshot()) {
            if (tab.sessionId !== sessionId || tab.kind !== KIND) continue;
            try {
              const candidate = Number(new URL(tab.contentId).searchParams.get('n'));
              if (Number.isSafeInteger(candidate) && candidate > number) number = candidate;
            } catch { /* 忽略非编号资源 */ }
          }
          counters.set(sessionId, ++number);
          return `${PREFIX}${encodeURIComponent(sessionId)}/${crypto.randomUUID()}?n=${number}`;
        }

        function validDraft(address, sessionId) {
          return sideQuestionsDrafts.validAddress(address, sessionId);
        }

        function seedDraft(address, quote, sessionId) {
          saveDraft(address, { text: '', quote, attempt: null, created: null }, sessionId);
        }

        /*
         * Function Design: captureMainLiveContext
         * Captures visible main-conversation prose from DOM excluding sidebars and inputs.
         */
        function captureMainLiveContext(maxChars = 14000) {
          try {
            if (typeof document === 'undefined') return '';
            const scrolls = [...document.querySelectorAll('[data-conversation-scroll]')];
            const mainScroll = scrolls.find(el => !el.closest('[data-sidebar-chat]') && !el.closest('.sideq-chat'));
            if (!mainScroll) return '';
            const candidates = [...mainScroll.querySelectorAll('[data-message-id], [data-chat-node], article, [role="listitem"]')];
            const blocks = [];
            for (const node of candidates) {
              if (node.closest('[data-composer-seat]') || node.closest('[data-sidebar-chat]') || node.closest('.sideq-chat')) continue;
              const txt = (node.innerText || '').trim();
              if (!txt) continue;
              if (blocks.length > 0 && blocks[blocks.length - 1] === txt) continue;
              blocks.push(txt);
            }
            const combined = blocks.length > 0
              ? blocks.slice(-6).join('\n\n')
              : (mainScroll.innerText || '').trim();
            return sideQuestionsDrafts.truncateLiveContext(combined, maxChars);
          } catch {
            return '';
          }
        }

        function isSessionRunning(sessionId) {
          try {
            const list = ctx.sessions.list.getSnapshot();
            return Boolean(list.byId?.[sessionId]?.running);
          } catch {
            return false;
          }
        }

        function findEditableDraftTabs(sessionId) {
          return ctx.sidebarRight.openTabs.getSnapshot().filter((tab) => {
            if (tab.sessionId !== sessionId || tab.kind !== KIND) return false;
            const d = readDraft(tab.contentId, sessionId);
            return !d || (!d.created && !d.attempt);
          });
        }

        /*
         * Function Design: launch
         * Opens a new independent Side Question in tab, split-pane, or floating-window mode.
         */
        function launch(sessionId, options = {}) {
          const { quote = '', mode = 'tab', tabActions = null } = options;
          if (!sessionId) return false;
          const mounted = ctx.sidebarRight.mounted.getSnapshot();
          if (!tabActions && mounted !== sessionId) return false;
          const address = draftAddress(sessionId);
          seedDraft(address, quote, sessionId);
          try {
            const openParams = { quote };
            if (mode === 'float') {
              ctx.sidebarRight.openResource(address, { kind: KIND, destination: 'float', params: openParams });
            } else if (mode === 'split') {
              if (tabActions) {
                tabActions.openResource(address, { preferNewPane: true, revealIfOpened: false, params: openParams });
              } else {
                ctx.sidebarRight.openResource(address, { kind: KIND, preferNewPane: true, revealIfOpened: false, params: openParams });
              }
            } else if (tabActions) {
              tabActions.openResource(address, { revealIfOpened: false, params: openParams });
            } else {
              ctx.sidebarRight.openResource(address, { kind: KIND, destination: 'sidebar', params: openParams });
            }
            return true;
          } catch (error) {
            dropDraft(address, sessionId);
            throw error;
          }
        }

        /*
         * Function Design: quoteToActiveOrNew
         * Appends or replaces the quote in an already-open editable draft tab, or opens a new one.
         */
        function quoteToActiveOrNew(sessionId, quote, fallbackMode = 'tab') {
          const editableTabs = findEditableDraftTabs(sessionId);
          const targetTab = editableTabs[editableTabs.length - 1];
          if (targetTab) {
            const receiver = quoteTargets.get(targetTab.contentId);
            if (receiver && receiver(quote)) {
              try {
                ctx.sidebarRight.openResource(targetTab.contentId, { kind: KIND, revealIfOpened: true });
              } catch { /* 浮窗场景下忽略停靠揭示异常 */ }
              return true;
            }
          }
          return launch(sessionId, { quote, mode: fallbackMode });
        }

        function openExistingSideChat(sessionId, childId, mode = 'tab') {
          const addr = sideQuestionsDrafts.createdAddress(childId, sessionId);
          if (mode === 'float') {
            ctx.sidebarRight.openResource(addr, { kind: 'subagentchat', destination: 'float' });
          } else if (mode === 'split') {
            ctx.sidebarRight.openResource(addr, { kind: 'subagentchat', preferNewPane: true });
          } else {
            ctx.sidebarRight.openResource(addr, { kind: 'subagentchat', destination: 'sidebar' });
          }
        }

        function slot(name, options, Component) {
          ctx.slots.inject(name, () => ctx.slots.register({ name, locale: NS, ...options }, Component));
        }

        /*
         * Function Design: useModelCatalog
         * Fetches and caches live provider/model/effort metadata from Host /models endpoint.
         *
         * +--------------------+     +-------------------+     +-----------------------+
         * | sessionId, childId | --> | POST /models      | --> | groups, current,busy  |
         * +--------------------+     +-------------------+     +-----------------------+
         */
        function useModelCatalog(sessionId, childId) {
          const ownerKey = `${sessionId || ''}:${childId || ''}`;
          const [catalog, setCatalog] = React.useState({ ownerKey: '', groups: [], current: null, defaultSelection: null });
          const [loading, setLoading] = React.useState(false);
          const [loadError, setLoadError] = React.useState('');
          const [reloadTick, setReloadTick] = React.useState(0);

          React.useEffect(() => {
            if (!sessionId) return undefined;
            const ctrl = new AbortController();
            setLoading(true);
            setLoadError('');
            fetch('/api/plugin/side-questions/models', {
              method: 'POST', credentials: 'same-origin', signal: ctrl.signal,
              headers: { 'Content-Type': 'application/json; charset=utf-8' },
              body: JSON.stringify(childId ? { sessionId, childId } : { sessionId }),
            })
              .then(res => res.json().then(data => ({ ok: res.ok, data })))
              .then(({ ok, data }) => {
                if (ctrl.signal.aborted) return;
                if (!ok || data?.ok !== true) {
                  setLoadError(data?.error || t('modelsUnavailable'));
                  return;
                }
                setCatalog({
                  ownerKey,
                  groups: Array.isArray(data.groups) ? data.groups : [],
                  current: sideQuestionsDrafts.normalizeModel(data.current),
                  defaultSelection: sideQuestionsDrafts.normalizeModel(data.default),
                });
              })
              .catch(err => {
                if (!ctrl.signal.aborted) setLoadError(err?.message || t('modelsUnavailable'));
              })
              .finally(() => {
                if (!ctrl.signal.aborted) setLoading(false);
              });
            return () => ctrl.abort();
          }, [sessionId, childId, ownerKey, reloadTick]);

          // 切换子会话时在最新 /models 返回前不透出旧会话的 current，避免触发按钮闪烁
          const matchedOwner = catalog.ownerKey === ownerKey;
          return {
            groups: catalog.groups,
            current: matchedOwner ? catalog.current : null,
            defaultSelection: catalog.defaultSelection,
            loading,
            loadError,
            refresh: () => setReloadTick(n => n + 1),
          };
        }

        /*
         * Function Design: SideModelPicker
         * Portal-rendered model + thinking-effort selector shared by both draft and live subagent composers.
         *
         * +----------------+     +---------------------------+     +----------------------+
         * | Trigger Pill   | --> | ReactDOM.createPortal()   | --> | Search + Models +    |
         * | Model · Effort |     | fixed menu above/below    |     | Reasoning Effort Bar |
         * +----------------+     +---------------------------+     +----------------------+
         */
        function SideModelPicker({ value, groups, loading, loadError, disabled, busy, onSelect, onRefresh }) {
          const [open, setOpen] = React.useState(false);
          const [query, setQuery] = React.useState('');
          const [menuPos, setMenuPos] = React.useState({ left: 16, bottom: 60, top: null });
          const triggerRef = React.useRef(null);
          const menuRef = React.useRef(null);
          const searchRef = React.useRef(null);

          const totalModels = React.useMemo(
            () => groups.reduce((acc, g) => acc + (Array.isArray(g.models) ? g.models.length : 0), 0),
            [groups],
          );

          const filteredGroups = React.useMemo(() => {
            const q = query.trim().toLowerCase();
            if (!q) return groups;
            return groups
              .map(g => ({
                ...g,
                models: (g.models || []).filter(m =>
                  (m.name || '').toLowerCase().includes(q)
                  || (m.id || '').toLowerCase().includes(q)
                  || (g.name || '').toLowerCase().includes(q)),
              }))
              .filter(g => g.models.length > 0);
          }, [groups, query]);

          const activeModelMeta = React.useMemo(() => {
            if (!value) return null;
            for (const g of groups) {
              if (g.id !== value.provider) continue;
              const found = (g.models || []).find(m => m.id === value.model);
              if (found) return found;
            }
            return null;
          }, [groups, value]);

          const efforts = activeModelMeta?.reasoning?.efforts || [];

          const updatePosition = React.useCallback(() => {
            const el = triggerRef.current;
            if (!el) return;
            const r = el.getBoundingClientRect();
            const left = Math.min(window.innerWidth - 312, Math.max(8, r.left));
            const spaceAbove = r.top;
            const spaceBelow = window.innerHeight - r.bottom;
            if (spaceAbove >= 260 || spaceAbove >= spaceBelow) {
              setMenuPos({ left, bottom: Math.max(8, window.innerHeight - r.top + 6), top: null });
            } else {
              setMenuPos({ left, top: Math.min(window.innerHeight - 200, r.bottom + 6), bottom: null });
            }
          }, []);

          React.useEffect(() => {
            if (!open) return undefined;
            updatePosition();
            onRefresh?.();
            const tId = setTimeout(() => { searchRef.current?.focus(); }, 20);
            const onDocDown = (e) => {
              if (menuRef.current?.contains(e.target) || triggerRef.current?.contains(e.target)) return;
              setOpen(false);
            };
            const onKeyDown = (e) => {
              if (e.key === 'Escape') setOpen(false);
            };
            document.addEventListener('pointerdown', onDocDown, true);
            document.addEventListener('keydown', onKeyDown);
            window.addEventListener('resize', updatePosition);
            return () => {
              clearTimeout(tId);
              document.removeEventListener('pointerdown', onDocDown, true);
              document.removeEventListener('keydown', onKeyDown);
              window.removeEventListener('resize', updatePosition);
            };
          }, [open, updatePosition]);

          const displayLabel = sideQuestionsDrafts.formatModelLabel(value, groups) || (loading ? t('loadingModels') : t('selectModel'));

          function pickModel(providerId, modelObj) {
            const defaultEffort = modelObj.reasoning?.defaultEffort;
            const sameModel = value && value.provider === providerId && value.model === modelObj.id;
            const effort = sameModel ? value.reasoningEffort : defaultEffort;
            const next = {
              provider: providerId,
              model: modelObj.id,
              ...(effort ? { reasoningEffort: effort } : {}),
            };
            onSelect(next);
            if (!modelObj.reasoning?.efforts?.length) setOpen(false);
          }

          function pickEffort(effortId) {
            if (!value) return;
            const next = effortId
              ? { provider: value.provider, model: value.model, reasoningEffort: effortId }
              : { provider: value.provider, model: value.model };
            onSelect(next);
            setOpen(false);
          }

          const menuNode = open && typeof document !== 'undefined'
            ? ReactDOM.createPortal(
              h('div', {
                ref: menuRef,
                className: 'sideq-model-menu',
                role: 'dialog',
                'aria-label': t('selectModel'),
                style: {
                  left: menuPos.left + 'px',
                  ...(menuPos.bottom !== null ? { bottom: menuPos.bottom + 'px' } : { top: menuPos.top + 'px' }),
                },
              },
              totalModels > 4 && h('div', { className: 'sideq-model-search' },
                h('input', {
                  ref: searchRef,
                  type: 'text',
                  value: query,
                  placeholder: t('searchModels'),
                  onChange: e => setQuery(e.target.value),
                })),
              h('div', { className: 'sideq-model-list' },
                loading && groups.length === 0 && h('div', { className: 'sideq-hint', style: { padding: '12px', textAlign: 'center' } }, t('loadingModels')),
                loadError && groups.length === 0 && h('div', { style: { padding: '10px', display: 'flex', flexDirection: 'column', gap: '6px', alignItems: 'center' } },
                  h('span', { className: 'sideq-error' }, loadError),
                  h('button', { type: 'button', className: 'sideq-button', onClick: () => onRefresh?.() }, t('retryModels'))),
                !loading && !loadError && filteredGroups.length === 0 && h('div', { className: 'sideq-hint', style: { padding: '12px', textAlign: 'center' } }, t('noModelsFound')),
                filteredGroups.map(group => h('div', { key: group.id },
                  h('div', { className: 'sideq-model-group' }, group.name || group.id),
                  group.models.map(m => {
                    const active = value && value.provider === group.id && value.model === m.id;
                    return h('button', {
                      key: group.id + '/' + m.id,
                      type: 'button',
                      className: 'sideq-model-opt' + (active ? ' is-active' : ''),
                      onClick: () => pickModel(group.id, m),
                    },
                    h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', minWidth: 0, overflow: 'hidden' } },
                      h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, m.name || m.id),
                      m.supportsImage === true && h('span', { className: 'sideq-vision-tag' }, t('visionBadge'))),
                    active && h('span', null, '✓'));
                  })))),
              efforts.length > 0 && h('div', { className: 'sideq-effort-bar' },
                h('div', { className: 'sideq-effort-title' }, t('thinkingLabel')),
                h('div', { className: 'sideq-effort-pills' },
                  h('button', {
                    type: 'button',
                    className: 'sideq-effort-pill' + (!value?.reasoningEffort ? ' is-active' : ''),
                    onClick: () => pickEffort(undefined),
                  }, t('thinkingDefault')),
                  efforts.map(eff => h('button', {
                    key: eff.id,
                    type: 'button',
                    className: 'sideq-effort-pill' + (value?.reasoningEffort === eff.id ? ' is-active' : ''),
                    onClick: () => pickEffort(eff.id),
                  }, eff.name || eff.id))))),
              document.body,
            )
            : null;

          return h(React.Fragment, null,
            h('button', {
              ref: triggerRef,
              type: 'button',
              className: 'sideq-model-btn',
              disabled: disabled || busy,
              title: displayLabel,
              'aria-haspopup': 'dialog',
              'aria-expanded': open,
              onClick: () => setOpen(v => !v),
            },
            h(ModelIcon, { size: 12 }),
            h('span', { className: 'sideq-model-label' }, busy ? '… ' + displayLabel : displayLabel),
            h('span', { style: { fontSize: '10px', opacity: 0.75 } }, '⌄')),
            menuNode);
        }

        /*
         * Function Design: SubagentModelControl
         * Injects full Model + Thinking Effort switching into native continuable subagentchat InputBar.
         * Returns null in main conversations so built-in ModelSelect stays untouched.
         */
        function SubagentModelControl({ useSession, useProjection }) {
          const subagent = useSession(s => s.subagent);
          const removed = useSession(s => s.removed);
          const isContinuableSubagent = !removed && subagent !== null && subagent.address?.mode === 'continuable';

          const parentId = isContinuableSubagent ? subagent.address.parentSessionId : '';
          const childId = isContinuableSubagent ? subagent.address.childSessionId : '';
          const projectedModel = typeof useProjection === 'function'
            ? useProjection('modelSelection', val => val?.next ?? val?.lastUsed ?? null)
            : null;

          const catalog = useModelCatalog(parentId, childId);
          const [override, setOverride] = React.useState(null);
          const [saving, setSaving] = React.useState(false);

          React.useEffect(() => {
            setOverride(null);
          }, [childId]);

          if (!isContinuableSubagent) return null;

          const currentValue = override || catalog.current || sideQuestionsDrafts.normalizeModel(projectedModel) || catalog.defaultSelection;

          async function handleSelect(nextSelection) {
            setOverride(nextSelection);
            setSaving(true);
            try {
              const res = await fetch('/api/plugin/side-questions/select-model', {
                method: 'POST', credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json; charset=utf-8' },
                body: JSON.stringify({
                  sessionId: parentId,
                  childId,
                  provider: nextSelection.provider,
                  model: nextSelection.model,
                  ...(nextSelection.reasoningEffort ? { reasoningEffort: nextSelection.reasoningEffort } : {}),
                }),
              });
              const data = await res.json();
              if (res.ok && data?.ok === true && data.selected) {
                setOverride(data.selected);
              }
            } catch {
              // 保留乐观更新状态或在下次目录刷新时同步
            } finally {
              setSaving(false);
            }
          }

          return h(SideModelPicker, {
            value: currentValue,
            groups: catalog.groups,
            loading: catalog.loading,
            loadError: catalog.loadError,
            disabled: removed,
            busy: saving,
            onSelect: handleSelect,
            onRefresh: catalog.refresh,
          });
        }

        /*
         * Function Design: useSideTasks
         * React hook combining Host persisted side-question rows, live session status,
         * and currently open draft tabs for the side task bar.
         */
        function useSideTasks(sessionId, enabled) {
          const [history, setHistory] = React.useState([]);
          const [busy, setBusy] = React.useState(false);
          const [tick, setTick] = React.useState(0);
          const sessionList = React.useSyncExternalStore(
            ctx.sessions.list.subscribe,
            ctx.sessions.list.getSnapshot,
            ctx.sessions.list.getSnapshot,
          );
          const openTabs = React.useSyncExternalStore(
            ctx.sidebarRight.openTabs.subscribe,
            ctx.sidebarRight.openTabs.getSnapshot,
            ctx.sidebarRight.openTabs.getSnapshot,
          );
          const draftSig = React.useSyncExternalStore(
            draftBus.subscribe,
            () => {
              let sig = '';
              for (const tab of openTabs) {
                if (tab.sessionId === sessionId && tab.kind === KIND) {
                  sig += tab.contentId + ':' + sideQuestionsDrafts.deriveTabTitle(draftBus.get(tab.contentId)) + '|';
                }
              }
              return sig;
            },
            () => '',
          );

          const refresh = React.useCallback(async () => {
            if (!sessionId) return;
            setBusy(true);
            try {
              const res = await fetch('/api/plugin/side-questions/list', {
                method: 'POST', credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json; charset=utf-8' },
                body: JSON.stringify({ sessionId }),
              });
              const data = await res.json();
              if (res.ok && data.ok === true && Array.isArray(data.items)) {
                setHistory(data.items);
              }
            } catch { /* 网络错误保持旧视图 */ }
            finally { setBusy(false); }
          }, [sessionId]);

          React.useEffect(() => {
            if (enabled) void refresh();
          }, [enabled, refresh, tick]);

          const forgetRow = React.useCallback(async (childId) => {
            if (!sessionId || !childId) return;
            try {
              await fetch('/api/plugin/side-questions/forget', {
                method: 'POST', credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json; charset=utf-8' },
                body: JSON.stringify({ sessionId, childId }),
              });
              setHistory(prev => prev.filter(item => item.childId !== childId));
            } catch { /* ignore */ }
          }, [sessionId]);

          const clearAll = React.useCallback(async () => {
            if (!sessionId) return;
            try {
              await fetch('/api/plugin/side-questions/clear', {
                method: 'POST', credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json; charset=utf-8' },
                body: JSON.stringify({ sessionId }),
              });
              setHistory([]);
            } catch { /* ignore */ }
          }, [sessionId]);

          const openDrafts = React.useMemo(() => openTabs
            .filter(tab => tab.sessionId === sessionId && tab.kind === KIND)
            .map(tab => {
              const d = readDraft(tab.contentId, sessionId);
              return {
                id: tab.id,
                contentId: tab.contentId,
                title: sideQuestionsDrafts.deriveTabTitle(d, t('new')),
              };
            }), [openTabs, sessionId, draftSig]);

          const chatRows = React.useMemo(() => history.slice().reverse().map(row => {
            const summary = sessionList.byId?.[row.childId];
            return {
              ...row,
              running: Boolean(summary?.running),
              displayLabel: summary?.displayTitle || row.label,
            };
          }), [history, sessionList.byId]);

          return {
            openDrafts,
            chatRows,
            busy,
            refresh: () => setTick(n => n + 1),
            forgetRow,
            clearAll,
          };
        }

        function SideTaskListView({ sessionId, currentContentId, tasks, onClose }) {
          if (tasks.openDrafts.length === 0 && tasks.chatRows.length === 0) {
            return h('div', { className: 'sideq-hint', style: { padding: '8px 4px', textAlign: 'center' } }, t('emptyTasks'));
          }
          return h('div', { className: 'sideq-task-list' },
            tasks.openDrafts.map(draftItem => h('div', {
              key: draftItem.contentId,
              className: 'sideq-task-row' + (currentContentId === draftItem.contentId ? ' is-current' : ''),
            },
            h('button', {
              type: 'button', className: 'sideq-task-main',
              onClick: () => {
                ctx.sidebarRight.openResource(draftItem.contentId, { kind: KIND, revealIfOpened: true });
                onClose?.();
              },
            },
            h('span', { className: 'sideq-task-dot is-draft' }),
            h('span', { className: 'sideq-task-label' }, draftItem.title),
            h('span', { className: 'sideq-task-badge' }, t('draftTag'))),
            h('div', { className: 'sideq-task-ops' },
              h('button', {
                type: 'button', className: 'sideq-mini-op', title: t('openInFloat'),
                onClick: () => {
                  ctx.sidebarRight.openResource(draftItem.contentId, { kind: KIND, destination: 'float' });
                  onClose?.();
                },
              }, h(FloatIcon, { size: 12 }))))),
            tasks.chatRows.map(row => h('div', {
              key: row.childId,
              className: 'sideq-task-row',
            },
            h('button', {
              type: 'button', className: 'sideq-task-main',
              onClick: () => { openExistingSideChat(sessionId, row.childId, 'tab'); onClose?.(); },
            },
            h('span', { className: 'sideq-task-dot' + (row.running ? ' is-running' : '') }),
            h('span', { className: 'sideq-task-label' }, row.displayLabel),
            h('span', { className: 'sideq-task-badge' }, t(row.running ? 'runningTag' : 'idleTag'))),
            h('div', { className: 'sideq-task-ops' },
              h('button', {
                type: 'button', className: 'sideq-mini-op', title: t('openInSplit'),
                onClick: () => { openExistingSideChat(sessionId, row.childId, 'split'); onClose?.(); },
              }, h(SplitIcon, { size: 12 })),
              h('button', {
                type: 'button', className: 'sideq-mini-op', title: t('openInFloat'),
                onClick: () => { openExistingSideChat(sessionId, row.childId, 'float'); onClose?.(); },
              }, h(FloatIcon, { size: 12 })),
              h('button', {
                type: 'button', className: 'sideq-mini-op', title: t('removeTask'),
                onClick: () => { void tasks.forgetRow(row.childId); },
              }, '×')))));
        }

        /*
         * Function Design: HeaderEntry
         * Renders the split button in the main conversation header: quick launch + task bar popover.
         */
        function HeaderEntry({ useSession }) {
          const sessionId = useSession(s => s.sessionId);
          const enabled = useSession(s => !s.removed && s.subagent === null);
          const [openMenu, setOpenMenu] = React.useState(false);
          const [pos, setPos] = React.useState({ top: 48, right: 16 });
          const [error, setError] = React.useState('');
          const anchorRef = React.useRef(null);
          const popoverRef = React.useRef(null);
          const tasks = useSideTasks(sessionId, enabled && openMenu);
          const openDraftCount = React.useSyncExternalStore(
            ctx.sidebarRight.openTabs.subscribe,
            () => ctx.sidebarRight.openTabs.getSnapshot().filter(tab => tab.sessionId === sessionId && (tab.kind === KIND || tab.kind === 'subagentchat')).length,
            () => 0,
          );

          React.useEffect(() => {
            if (!openMenu) return;
            const onDocDown = (e) => {
              if (popoverRef.current?.contains(e.target) || anchorRef.current?.contains(e.target)) return;
              setOpenMenu(false);
            };
            const onKeyDown = (e) => { if (e.key === 'Escape') setOpenMenu(false); };
            document.addEventListener('pointerdown', onDocDown, true);
            document.addEventListener('keydown', onKeyDown);
            return () => {
              document.removeEventListener('pointerdown', onDocDown, true);
              document.removeEventListener('keydown', onKeyDown);
            };
          }, [openMenu]);

          if (!enabled) return null;

          function openPopover() {
            if (anchorRef.current) {
              const r = anchorRef.current.getBoundingClientRect();
              setPos({ top: Math.round(r.bottom + 6), right: Math.max(12, Math.round(window.innerWidth - r.right)) });
            }
            setOpenMenu(v => !v);
          }

          return h('span', { className: 'sideq-header-pill', ref: anchorRef },
            h('div', { className: 'sideq-split-group' },
              h('button', {
                type: 'button', className: 'sideq-split-main', title: error || t('new'), 'aria-label': t('new'),
                onClick: () => {
                  try { setError(launch(sessionId, { mode: 'tab' }) ? '' : t('unavailable')); }
                  catch (e) { setError(String(e.message || e)); }
                },
              }, h(SideChatIcon, { size: 14 }), h('span', null, t('headerButton'))),
              h('button', {
                type: 'button', className: 'sideq-split-drop', title: t('taskBarTitle'),
                'aria-haspopup': 'dialog', 'aria-expanded': openMenu,
                onClick: openPopover,
              },
              openDraftCount > 0 && h('span', { className: 'sideq-badge' }, String(openDraftCount)),
              h('span', { style: { fontSize: '10px', lineHeight: 1 } }, '▾'))),
            openMenu && h('div', {
              ref: popoverRef, className: 'sideq-popover', role: 'dialog', 'aria-label': t('taskBarTitle'),
              style: { top: pos.top + 'px', right: pos.right + 'px' },
            },
            h('div', { className: 'sideq-drawer-top' },
              h('span', { className: 'sideq-drawer-title' }, t('taskBarTitle')),
              tasks.chatRows.length > 0 && h('button', {
                type: 'button', className: 'sideq-link-btn',
                onClick: () => { void tasks.clearAll(); },
              }, t('clearHistory'))),
            h('div', { className: 'sideq-popover-modes' },
              h('button', {
                type: 'button', className: 'sideq-button',
                onClick: () => { launch(sessionId, { mode: 'tab' }); setOpenMenu(false); },
              }, '+ ', t('newTab')),
              h('button', {
                type: 'button', className: 'sideq-button',
                onClick: () => { launch(sessionId, { mode: 'split' }); setOpenMenu(false); },
              }, h(SplitIcon, { size: 12 }), t('splitWindow')),
              h('button', {
                type: 'button', className: 'sideq-button',
                onClick: () => { launch(sessionId, { mode: 'float' }); setOpenMenu(false); },
              }, h(FloatIcon, { size: 12 }), t('floatWindow'))),
            h(SideTaskListView, {
              sessionId, currentContentId: null, tasks,
              onClose: () => setOpenMenu(false),
            })),
            error && h('span', { className: 'sideq-error', role: 'alert', style: { marginLeft: '6px' } }, error));
        }

        /*
         * Function Design: QuoteAndSideSelectionBar
         * Shadows built-in Quote interaction at priority -10 so settled assistant selections
         * display BOTH "Ask in Sidebar" (primary) and native "Quote" + "Quote to Side" + "Split".
         *
         * +--------------------+     +----------------------------------+
         * | text-interaction   | --> | [Ask in Sidebar] [Quote] [Split] |
         * | key: 'quote' (-10) |     | expands rightbar on click        |
         * +--------------------+     +----------------------------------+
         */
        function QuoteAndSideSelectionBar({ useSession, readText, clearSelection, dismiss, inputActions }) {
          const sessionId = useSession(s => s.sessionId);
          const subagent = useSession(s => s.subagent);
          const removed = useSession(s => s.removed);
          const enabled = !removed && (subagent === null || subagent.address?.mode === 'continuable');
          const rootSessionId = subagent?.address?.parentSessionId || sessionId;
          const [error, setError] = React.useState('');
          const hasEditableDraft = React.useSyncExternalStore(
            ctx.sidebarRight.openTabs.subscribe,
            () => findEditableDraftTabs(rootSessionId).length > 0,
            () => false,
          );

          React.useEffect(() => { if (!enabled) dismiss(); }, [enabled, dismiss]);
          if (!enabled) return null;

          function triggerSidebar(actionMode) {
            const quote = readText();
            if (typeof quote !== 'string' || !quote.trim()) { dismiss(); return; }
            try {
              const ok = actionMode === 'append'
                ? quoteToActiveOrNew(rootSessionId, quote, 'tab')
                : launch(rootSessionId, { quote, mode: actionMode });
              if (!ok) { setError(t('unavailable')); return; }
              clearSelection();
              dismiss();
            } catch (e) { setError(String(e.message || e)); }
          }

          function triggerNativeQuote() {
            const quote = readText();
            if (typeof quote !== 'string' || !quote.trim()) { dismiss(); return; }
            if (typeof inputActions?.insertQuote === 'function' && inputActions.insertQuote(quote)) {
              clearSelection();
              dismiss();
            }
          }

          return h('div', { className: 'sideq-sel-bar', 'data-sideq-native-sel': '' },
            h('button', {
              type: 'button', className: 'sideq-sel-btn sideq-sel-primary', 'aria-label': t('askInSidebar'),
              onPointerDown: e => e.preventDefault(), onClick: () => triggerSidebar('tab'),
            }, h(SideChatIcon, { size: 13 }), t('askInSidebar')),
            typeof inputActions?.insertQuote === 'function' && h('button', {
              type: 'button', className: 'sideq-sel-btn',
              onPointerDown: e => e.preventDefault(), onClick: triggerNativeQuote,
            }, t('nativeQuote')),
            hasEditableDraft && h('button', {
              type: 'button', className: 'sideq-sel-btn',
              onPointerDown: e => e.preventDefault(), onClick: () => triggerSidebar('append'),
            }, t('quoteToSide')),
            h('button', {
              type: 'button', className: 'sideq-sel-btn', title: t('openInSplit'),
              onPointerDown: e => e.preventDefault(), onClick: () => triggerSidebar('split'),
            }, h(SplitIcon, { size: 12 }), t('splitWindow')),
            error && h('span', { className: 'sideq-error', role: 'alert' }, error));
        }

        /*
         * Function Design: LiveStreamSelectionBar
         * Universal fallback selection bar covering streaming output, code blocks, reasoning,
         * user messages, and tool output whenever DSH's native text-interaction bar is absent.
         *
         * +--------------------+     +-------------------------+     +--------------------+
         * | pointerup / keyup  | --> | native sel bar visible? | -no-> floating sidebar bar |
         * +--------------------+     +-------------------------+     +--------------------+
         */
        function LiveStreamSelectionBar() {
          const [snap, setSnap] = React.useState(null);
          const barRef = React.useRef(null);

          React.useEffect(() => {
            if (typeof document === 'undefined') return undefined;
            let timer = null;

            function hasVisibleNativeSelectionBar() {
              const nodes = document.querySelectorAll('[data-sideq-native-sel]');
              for (const node of nodes) {
                const host = node.parentElement || node;
                const style = window.getComputedStyle(host);
                if (style.visibility !== 'hidden' && style.display !== 'none' && node.offsetWidth > 0) {
                  return true;
                }
              }
              return false;
            }

            function isExcludedElement(el) {
              if (!el || el.nodeType !== 1) return false;
              return Boolean(
                el.closest('.sideq-chat')
                || el.closest('[data-sidebar-chat]')
                || el.closest('[data-composer-seat]')
                || el.closest('[data-text-interaction-exclude]')
                || el.closest('textarea, input, [contenteditable="true"]'),
              );
            }

            function inspectSelection() {
              if (hasVisibleNativeSelectionBar()) {
                setSnap(null);
                return;
              }
              const sessionId = ctx.sidebarRight.mounted.getSnapshot();
              if (!sessionId) { setSnap(null); return; }
              const binding = ctx.sessions.binding(sessionId);
              const session = binding?.session.getSnapshot();
              if (!session || session.removed || session.subagent !== null) { setSnap(null); return; }

              const sel = window.getSelection?.();
              if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
              const text = sel.toString();
              if (!text || !text.trim()) return;

              const range = sel.getRangeAt(0);
              const anchorEl = range.commonAncestorContainer.nodeType === 1
                ? range.commonAncestorContainer
                : range.commonAncestorContainer.parentElement;
              const startEl = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
              const endEl = range.endContainer.nodeType === 1 ? range.endContainer : range.endContainer.parentElement;

              const scrollRoot = anchorEl?.closest?.('[data-conversation-scroll]');
              if (!scrollRoot) return;
              if (isExcludedElement(anchorEl) || isExcludedElement(startEl) || isExcludedElement(endEl)) return;

              const rect = range.getBoundingClientRect();
              if (!rect || (rect.width === 0 && rect.height === 0)) return;
              const x = Math.min(window.innerWidth - 160, Math.max(160, rect.left + rect.width / 2));
              const top = rect.top > 58 ? rect.top - 44 : Math.min(window.innerHeight - 54, rect.bottom + 8);
              setSnap({ sessionId, text, x, top });
            }

            function scheduleInspect() {
              if (timer) clearTimeout(timer);
              timer = setTimeout(inspectSelection, 36);
            }

            function onPointerDown(e) {
              if (barRef.current?.contains(e.target)) return;
              setSnap(null);
            }

            function onKeyUp(e) {
              if (e.key === 'Escape') { setSnap(null); return; }
              if (e.shiftKey || e.key.startsWith('Arrow')) scheduleInspect();
            }

            function onSelectionChange() {
              const sel = window.getSelection?.();
              if (!sel || sel.isCollapsed) setSnap(null);
            }

            document.addEventListener('pointerup', scheduleInspect, true);
            document.addEventListener('pointerdown', onPointerDown, true);
            document.addEventListener('keyup', onKeyUp, true);
            document.addEventListener('selectionchange', onSelectionChange);
            return () => {
              if (timer) clearTimeout(timer);
              document.removeEventListener('pointerup', scheduleInspect, true);
              document.removeEventListener('pointerdown', onPointerDown, true);
              document.removeEventListener('keyup', onKeyUp, true);
              document.removeEventListener('selectionchange', onSelectionChange);
            };
          }, []);

          if (!snap) return null;
          const hasEditableDraft = findEditableDraftTabs(snap.sessionId).length > 0;

          function runAction(mode) {
            try {
              if (mode === 'append') quoteToActiveOrNew(snap.sessionId, snap.text, 'tab');
              else launch(snap.sessionId, { quote: snap.text, mode });
              window.getSelection?.()?.removeAllRanges?.();
            } catch { /* 忽略会话已切换时的异常 */ }
            setSnap(null);
          }

          return h('div', {
            ref: barRef,
            className: 'sideq-sel-bar sideq-sel-float',
            style: { left: snap.x + 'px', top: snap.top + 'px' },
          },
          h('button', {
            type: 'button', className: 'sideq-sel-btn sideq-sel-primary',
            onPointerDown: e => e.preventDefault(), onClick: () => runAction('tab'),
          }, h(SideChatIcon, { size: 13 }), t('askInSidebar')),
          hasEditableDraft && h('button', {
            type: 'button', className: 'sideq-sel-btn',
            onPointerDown: e => e.preventDefault(), onClick: () => runAction('append'),
          }, t('quoteToSide')),
          h('button', {
            type: 'button', className: 'sideq-sel-btn',
            onPointerDown: e => e.preventDefault(), onClick: () => runAction('split'),
          }, h(SplitIcon, { size: 12 }), t('splitWindow')));
        }

        /*
         * Function Design: AssistantReplyAction
         * Adds a compact side-chat action icon at the bottom of finalized assistant messages.
         */
        function AssistantReplyAction({ useSession }) {
          const sessionId = useSession(s => s.sessionId);
          const enabled = useSession(s => !s.removed && s.subagent === null);
          if (!enabled) return null;
          return h('button', {
            type: 'button', className: 'sideq-msg-action',
            title: t('askInSidebar'), 'aria-label': t('askAboutReply'),
            onClick: (e) => {
              let quote = '';
              try {
                const msgEl = e.currentTarget.closest('[data-message-id], [data-chat-node], article, [role="listitem"]');
                const raw = (msgEl?.innerText || '').trim();
                if (raw) quote = sideQuestionsDrafts.truncateLiveContext(raw, 4000);
              } catch { /* 安全降级为空引用 */ }
              try { launch(sessionId, { quote, mode: 'tab' }); } catch { /* ignore */ }
            },
          }, h(SideChatIcon, { size: 14 }));
        }

        function TabMenuActions({ dismiss, useSession }) {
          const sessionId = useSession(s => s.sessionId);
          const enabled = useSession(s => !s.removed);
          if (!enabled) return null;
          return h(React.Fragment, null,
            h('button', {
              type: 'button', role: 'menuitem', className: 'sideq-menu-item',
              onClick: () => { dismiss(); try { launch(sessionId, { mode: 'tab' }); } catch { /* ignore */ } },
            }, h(SideChatIcon, { size: 13 }), t('menuNewTab')),
            h('button', {
              type: 'button', role: 'menuitem', className: 'sideq-menu-item',
              onClick: () => { dismiss(); try { launch(sessionId, { mode: 'split' }); } catch { /* ignore */ } },
            }, h(SplitIcon, { size: 13 }), t('menuSplit')),
            h('button', {
              type: 'button', role: 'menuitem', className: 'sideq-menu-item',
              onClick: () => { dismiss(); try { launch(sessionId, { mode: 'float' }); } catch { /* ignore */ } },
            }, h(FloatIcon, { size: 13 }), t('menuFloat')));
        }

        function TabTitle(props) {
          const { tab } = props.useTabInfo();
          const sessionId = props.useSession(s => s.sessionId);
          const liveDraft = React.useSyncExternalStore(
            draftBus.subscribe,
            () => readDraft(tab.contentId, sessionId),
            () => null,
          );
          return h('span', null, sideQuestionsDrafts.deriveTabTitle(liveDraft, t('new')));
        }

        function Draft(props) {
          const { tab, panel } = props.useTabInfo();
          const sessionId = props.useSession(s => s.sessionId);
          return h(Editor, { key: tab.contentId, tab, panel, sessionId });
        }

        /*
         * Function Design: Editor
         * Antigravity-style Side Question workspace with multi-window header, task bar drawer,
         * model + thinking effort picker, image paste/attach, and live context capture.
         */
        function Editor({ tab, panel, sessionId }) {
          const [draft, setDraft] = React.useState(() => readDraft(tab.contentId, sessionId) ?? {
            text: '',
            quote: typeof tab.navigation.params?.quote === 'string' ? tab.navigation.params.quote : '',
            attempt: null,
            created: null,
          });
          const current = React.useRef(draft);
          const lock = React.useRef(false);
          const alive = React.useRef(true);
          const composing = React.useRef(false);
          const request = React.useRef(null);
          const textarea = React.useRef(null);
          const fileInputRef = React.useRef(null);
          const [busy, setBusy] = React.useState(false);
          const [error, setError] = React.useState('');
          const [quoteExpanded, setQuoteExpanded] = React.useState(false);
          const [drawerOpen, setDrawerOpen] = React.useState(false);
          const [images, setImages] = React.useState([]);
          const [dragActive, setDragActive] = React.useState(false);

          const modelCatalog = useModelCatalog(sessionId, null);
          const mainRunning = React.useSyncExternalStore(
            ctx.sessions.list.subscribe,
            () => isSessionRunning(sessionId),
            () => false,
          );
          const tasks = useSideTasks(sessionId, drawerOpen);

          const editable = !busy && !draft.created && !draft.attempt;
          const valid = validDraft(tab.contentId, sessionId);
          const activeModel = draft.model || modelCatalog.current || modelCatalog.defaultSelection || null;
          const activeModelMeta = React.useMemo(() => {
            if (!activeModel) return null;
            for (const g of modelCatalog.groups) {
              if (g.id !== activeModel.provider) continue;
              const found = (g.models || []).find(m => m.id === activeModel.model);
              if (found) return found;
            }
            return null;
          }, [modelCatalog.groups, activeModel]);
          const imageUnsupportedWarning = images.length > 0 && activeModelMeta && activeModelMeta.supportsImage === false;

          function update(patch) {
            if (!alive.current || tab.signal.aborted) return false;
            const next = { ...current.current, ...patch };
            current.current = next;
            saveDraft(tab.contentId, next, sessionId);
            setDraft(next);
            return true;
          }

          React.useEffect(() => {
            draftBus.set(tab.contentId, current.current);
          }, [tab.contentId]);

          React.useEffect(() => {
            return registerQuoteTarget(tab.contentId, (incomingQuote) => {
              if (!alive.current || tab.signal.aborted) return false;
              const cur = current.current;
              if (cur.created || cur.attempt || lock.current) return false;
              const merged = cur.quote && cur.quote !== incomingQuote
                ? `${cur.quote}\n\n---\n\n${incomingQuote}`
                : incomingQuote;
              const ok = update({ quote: merged });
              if (ok) textarea.current?.focus({ preventScroll: true });
              return ok;
            });
          }, [tab.contentId, tab.signal]);

          React.useEffect(() => {
            alive.current = true;
            const abort = () => { request.current?.abort(); };
            tab.signal.addEventListener('abort', abort, { once: true });
            return () => {
              alive.current = false;
              tab.signal.removeEventListener('abort', abort);
              request.current?.abort();
              request.current = null;
            };
          }, [tab.signal]);

          React.useEffect(() => {
            if (tab.visible && valid && !current.current.attempt && !current.current.created) {
              textarea.current?.focus({ preventScroll: true });
            }
          }, [tab.visible, valid]);

          async function addImageFiles(fileList) {
            if (!editable || !valid || !fileList?.length) return;
            const incoming = [...fileList];
            if (images.length + incoming.length > MAX_IMAGES) {
              setError(t('tooManyImages'));
              return;
            }
            const nextItems = [];
            for (const f of incoming) {
              if (!ALLOWED_IMAGE_TYPES.has(f.type)) {
                setError(t('unsupportedImage'));
                return;
              }
              if (f.size > 4 * 1024 * 1024) {
                setError(t('imageTooLarge'));
                return;
              }
              try {
                nextItems.push(await fileToImageAttachment(f));
              } catch {
                setError(t('unsupportedImage'));
                return;
              }
            }
            if (alive.current && !tab.signal.aborted) {
              setError('');
              setImages(prev => [...prev, ...nextItems].slice(0, MAX_IMAGES));
            }
          }

          function opened(address) {
            return ctx.sidebarRight.openTabs.getSnapshot().some(item => item.sessionId === sessionId && item.contentId === address);
          }

          function openCreated() {
            const address = current.current.created;
            if (!address || !alive.current || tab.signal.aborted) return;
            tab.actions.openResource(address, { replaceTab: true, revealIfOpened: false });
            if (!opened(address)) throw new Error(t('openFailed'));
          }

          function handleCaptureLive() {
            if (!editable || !valid) return;
            const captured = captureMainLiveContext(4000);
            if (!captured) {
              setError(t('noLiveOutput'));
              return;
            }
            setError('');
            if (update({ quote: captured })) {
              textarea.current?.focus({ preventScroll: true });
            }
          }

          function handleFloatCurrent() {
            try {
              if (panel?.isFloating) launch(sessionId, { mode: 'float' });
              else ctx.sidebarRight.float(tab.id);
            } catch {
              launch(sessionId, { mode: 'float' });
            }
          }

          async function send() {
            if (lock.current || !alive.current || tab.signal.aborted || !valid) return;
            const state = current.current;
            if (!state.created && !state.attempt && !state.text.trim() && !state.quote.trim() && images.length === 0) return;
            lock.current = true;
            setBusy(true);
            setError('');
            const controller = new AbortController();
            request.current = controller;
            const active = () => alive.current && !tab.signal.aborted && request.current === controller;
            const abort = () => controller.abort();
            tab.signal.addEventListener('abort', abort, { once: true });
            const timeout = setTimeout(abort, 45000);
            try {
              if (!state.created) {
                const liveContext = isSessionRunning(sessionId) ? captureMainLiveContext(14000) : '';
                const effectiveState = state.model ? state : { ...state, model: activeModel };
                const attempt = sideQuestionsDrafts.prepare(effectiveState, sessionId, crypto.randomUUID(), {
                  discuss: t('discuss'), instruction: t('instruction'), quoted: t('quoted'), question: t('question'),
                }, liveContext, images);
                if (!state.attempt) update({ attempt });
                const response = await fetch('/api/plugin/side-questions/create', {
                  method: 'POST', credentials: 'same-origin', signal: controller.signal,
                  headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify(attempt),
                });
                const data = await response.json();
                if (!active()) return;
                if (!response.ok || data.ok !== true || typeof data.childId !== 'string' || !data.childId) {
                  const confirmed = data.ok === false;
                  update({
                    attempt: sideQuestionsDrafts.afterFailure(current.current.attempt, {
                      wasRetry: Boolean(state.attempt), status: response.status, confirmed,
                    }),
                  });
                  const codeKey = ({
                    MODEL_DOES_NOT_SUPPORT_IMAGES: 'imageUnsupportedModel',
                    ACTIVATION_LIMIT_REACHED: 'limitReached',
                    MAX_DEPTH_EXCEEDED: 'maxDepth',
                  })[data.code];
                  const statusKey = ({
                    400: 'invalidRequest', 401: 'auth', 403: 'auth', 404: 'parentNotReady',
                    409: 'conflict', 413: 'tooLarge', 429: 'limitReached', 502: 'startupFailed', 503: 'notReady',
                  })[response.status];
                  const msgKey = codeKey || statusKey || 'failed';
                  let message = confirmed ? t(msgKey) : t('uncertain');
                  if (confirmed && !codeKey && response.status === 502 && typeof data.error === 'string' && data.error.trim()) {
                    message += ` (${data.error.trim()})`;
                  }
                  throw Object.assign(new Error(message), { confirmed });
                }
                update({ created: sideQuestionsDrafts.createdAddress(data.childId, sessionId), attempt: null });
              }
              if (active()) {
                try { openCreated(); }
                catch { if (active()) setError(t('openFailed')); }
              }
            } catch (e) {
              if (active()) setError(e.confirmed ? e.message : current.current.attempt ? t('uncertain') : t('failed'));
            } finally {
              clearTimeout(timeout);
              tab.signal.removeEventListener('abort', abort);
              if (request.current === controller) {
                request.current = null;
                lock.current = false;
                if (alive.current && !tab.signal.aborted) setBusy(false);
              }
            }
          }

          const canSend = valid && !busy && (draft.created || draft.attempt || draft.text.trim() || draft.quote.trim() || images.length > 0);
          const quickChips = [
            { label: t('chipExplain'), prompt: t('chipExplainPrompt') },
            { label: t('chipEdgeCases'), prompt: t('chipEdgeCasesPrompt') },
            { label: t('chipSummarize'), prompt: t('chipSummarizePrompt') },
            { label: t('chipImprove'), prompt: t('chipImprovePrompt') },
          ];
          const quoteIsLong = draft.quote.length > 160 || draft.quote.includes('\n');

          return h('section', { className: 'sideq-chat', 'aria-busy': busy, 'data-sideq-draft': tab.contentId },
            h('header', { className: 'sideq-header' },
              h('div', { className: 'sideq-header-left' },
                h('span', { className: 'sideq-header-title' }, t('new')),
                mainRunning && h('span', { className: 'sideq-live-pill' },
                  h('span', { className: 'sideq-live-dot' }),
                  t('liveActive'))),
              h('div', { className: 'sideq-header-actions' },
                h('button', {
                  type: 'button', className: 'sideq-icon-btn', title: t('new'),
                  onClick: () => {
                    try { launch(sessionId, { mode: 'tab', tabActions: tab.actions }); }
                    catch (e) { setError(String(e.message || e)); }
                  },
                }, '+ ', t('newTab')),
                h('button', {
                  type: 'button', className: 'sideq-icon-btn', title: t('openInSplit'),
                  onClick: () => {
                    try { launch(sessionId, { mode: 'split', tabActions: tab.actions }); }
                    catch (e) { setError(String(e.message || e)); }
                  },
                }, h(SplitIcon, { size: 12 }), t('splitWindow')),
                h('button', {
                  type: 'button', className: 'sideq-icon-btn', title: t('openInFloat'),
                  onClick: handleFloatCurrent,
                }, h(FloatIcon, { size: 12 }), t('floatWindow')),
                h('button', {
                  type: 'button', className: 'sideq-icon-btn', 'aria-expanded': drawerOpen,
                  title: t('taskBarTitle'), onClick: () => setDrawerOpen(v => !v),
                }, h(ListIcon, { size: 12 }), t('sideChats')))),

            drawerOpen && h('div', { className: 'sideq-drawer' },
              h('div', { className: 'sideq-drawer-top' },
                h('span', { className: 'sideq-drawer-title' }, t('taskBarTitle')),
                tasks.chatRows.length > 0 && h('button', {
                  type: 'button', className: 'sideq-link-btn',
                  onClick: () => { void tasks.clearAll(); },
                }, t('clearHistory'))),
              h(SideTaskListView, {
                sessionId, currentContentId: tab.contentId, tasks,
                onClose: () => setDrawerOpen(false),
              })),

            h('div', { className: 'sideq-hero' },
              h('span', { className: 'sideq-hero-icon' }, h(SideChatIcon, { size: 28 })),
              h('p', { className: 'sideq-hero-title' }, t('heroTitle')),
              h('p', { className: 'sideq-hero-sub' }, t('heroSub')),
              editable && valid && h('div', { className: 'sideq-chips' },
                quickChips.map(chip => h('button', {
                  key: chip.label, type: 'button', className: 'sideq-chip',
                  onClick: () => {
                    const nextText = draft.text.trim() ? draft.text + '\n' + chip.prompt : chip.prompt;
                    if (update({ text: nextText })) textarea.current?.focus({ preventScroll: true });
                  },
                }, chip.label)))),

            h('form', { className: 'sideq-compose-wrap', onSubmit: e => { e.preventDefault(); void send(); } },
              (!valid || error) && h('div', { className: 'sideq-error', role: 'alert' }, !valid ? t('invalid') : error),
              imageUnsupportedWarning && h('div', { className: 'sideq-warn', role: 'status' }, t('textOnlyWarn')),
              h('div', {
                className: 'sideq-compose-box' + (dragActive ? ' is-drag' : ''),
                onDragOver: (e) => { if (editable && e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); setDragActive(true); } },
                onDragLeave: () => setDragActive(false),
                onDrop: (e) => {
                  setDragActive(false);
                  if (editable && e.dataTransfer?.files?.length) {
                    e.preventDefault();
                    void addImageFiles(e.dataTransfer.files);
                  }
                },
              },
              draft.quote
                ? h('div', { className: 'sideq-quote-chip' },
                  h('div', { className: 'sideq-quote-top' },
                    h('span', null, '“ ', t('quote')),
                    h('div', { style: { display: 'flex', alignItems: 'center', gap: '4px' } },
                      quoteIsLong && h('button', {
                        type: 'button', className: 'sideq-link-btn',
                        onClick: () => setQuoteExpanded(v => !v),
                      }, t(quoteExpanded ? 'collapseQuote' : 'expandQuote')),
                      h('button', {
                        type: 'button', className: 'sideq-mini-op', disabled: !editable,
                        title: t('remove'), 'aria-label': t('remove'),
                        onClick: () => { if (update({ quote: '' })) textarea.current?.focus({ preventScroll: true }); },
                      }, '×'))),
                  h('div', { className: 'sideq-quote-body' + (quoteExpanded ? ' is-expanded' : '') }, draft.quote))
                : (editable && valid && h('div', { className: 'sideq-capture-row' },
                  h('button', {
                    type: 'button', className: 'sideq-capture-btn',
                    onClick: handleCaptureLive,
                  }, h(SparkIcon, { size: 12 }), t('captureLive')))),
              images.length > 0 && h('div', { className: 'sideq-images-strip' },
                images.map(img => h('div', { key: img.id, className: 'sideq-thumb' },
                  h('img', { src: img.previewUrl, alt: '' }),
                  editable && h('button', {
                    type: 'button', className: 'sideq-thumb-rm',
                    onClick: () => setImages(prev => prev.filter(item => item.id !== img.id)),
                  }, '×')))),
              h('textarea', {
                ref: textarea, className: 'sideq-input', rows: 2, value: draft.text,
                readOnly: !editable || !valid, placeholder: t('placeholder'), 'aria-label': t('placeholder'),
                onChange: e => { if (update({ text: e.target.value })) setError(''); },
                onPaste: (e) => {
                  const items = e.clipboardData?.items;
                  if (!items || !editable) return;
                  const pastedImages = [];
                  for (const item of items) {
                    if (item.kind === 'file' && ALLOWED_IMAGE_TYPES.has(item.type)) {
                      const file = item.getAsFile();
                      if (file) pastedImages.push(file);
                    }
                  }
                  if (pastedImages.length > 0) {
                    e.preventDefault();
                    void addImageFiles(pastedImages);
                  }
                },
                onCompositionStart: () => { composing.current = true; },
                onCompositionEnd: () => { composing.current = false; },
                onKeyDown: e => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.repeat
                    && !composing.current && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
                    e.preventDefault();
                    void send();
                  }
                },
              }),
              h('div', { className: 'sideq-footer' },
                h('div', { className: 'sideq-footer-left' },
                  h('input', {
                    ref: fileInputRef, type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif',
                    multiple: true, hidden: true,
                    onChange: (e) => {
                      const picked = e.target.files;
                      if (picked?.length) void addImageFiles(picked);
                      e.target.value = '';
                    },
                  }),
                  h('button', {
                    type: 'button', className: 'sideq-attach-btn', disabled: !editable || !valid,
                    title: t('attachImage'), 'aria-label': t('attachImage'),
                    onClick: () => fileInputRef.current?.click(),
                  }, h(ImageIcon, { size: 13 })),
                  h(SideModelPicker, {
                    value: activeModel,
                    groups: modelCatalog.groups,
                    loading: modelCatalog.loading,
                    loadError: modelCatalog.loadError,
                    disabled: !editable || !valid,
                    busy: false,
                    onSelect: (nextModel) => { update({ model: nextModel }); },
                    onRefresh: modelCatalog.refresh,
                  })),
                h('div', { className: 'sideq-footer-right' },
                  h('small', { className: 'sideq-hint', role: busy ? 'status' : undefined },
                    t(busy ? 'pendingHint' : draft.attempt ? 'recoverHint' : 'hint')),
                  h('button', { type: 'submit', className: 'sideq-button sideq-primary', disabled: !canSend },
                    t(busy ? 'sending' : draft.created ? 'reopen' : draft.attempt ? 'retry' : 'send')))))));
        }

        function LegacyDraft(props) {
          const { tab, panel } = props.useTabInfo();
          const sessionId = props.useSession(s => s.sessionId);
          const migrated = React.useRef(false);
          React.useEffect(() => {
            if (!tab.visible || tab.signal.aborted || migrated.current) return;
            migrated.current = true;
            const address = draftAddress(sessionId);
            const saved = readDraft(tab.contentId, sessionId);
            saveDraft(address, saved ?? { text: '', quote: '', attempt: null, created: null }, sessionId);
            const placed = () => ctx.sidebarRight.openTabs.getSnapshot()
              .some(item => item.sessionId === sessionId && item.kind === KIND && item.contentId === address);
            try {
              if (panel.isFloating) {
                tab.actions.openResource(address, { replaceTab: true, revealIfOpened: false });
              } else {
                let paneId = migrationPanes.get(sessionId) ?? panel.id;
                tab.actions.openResource(address, { paneId, revealIfOpened: false });
                if (!placed()) {
                  migrationPanes.delete(sessionId);
                  paneId = panel.id;
                  tab.actions.openResource(address, { replaceTab: true, revealIfOpened: false });
                }
                if (placed()) migrationPanes.set(sessionId, paneId);
              }
              if (!placed()) throw new Error(t('unavailable'));
              if (!tab.signal.aborted) tab.actions.close();
            } catch {
              migrated.current = placed();
              if (!migrated.current) dropDraft(address, sessionId);
            }
          }, [tab.visible, tab.signal, tab.actions, tab.contentId, panel.id, panel.isFloating, sessionId]);
          return h(Draft, props);
        }

        // 注册多开型右侧栏标签，并加入 Guide 入口卡片（点击右栏 + 即可看到 New Side Question）
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: ID,
          kind: KIND,
          multiple: true,
          patterns: [PREFIX + '**'],
          keepMounted: true,
          canOpen: address => {
            try {
              const url = new URL(address);
              return (url.protocol === 'dsh-resource:' && url.hostname === 'sideqdraft')
                || (url.protocol === 'sidebar:' && url.hostname === 'sideq-draft');
            } catch { return false; }
          },
          title: address => {
            try {
              const n = new URL(address).searchParams.get('n');
              return n ? `${t('title')} ${n}` : t('new');
            } catch { return t('new'); }
          },
          guide: [{
            id: 'new',
            order: 5,
            title: () => t('new'),
            description: () => t('guideDesc'),
            icon: SideChatIcon,
          }],
        }));

        ctx.effect(() => ctx.sidebarRightTabs.register({ id: ID + '/legacy', kind: 'sideq', keepMounted: true, title: () => t('title') }));
        for (const kind of [KIND, 'sideq']) {
          ctx.effect(() => ctx.sidebarRight.registerCloseHandler(kind, (sessionId, tab) => { dropDraft(tab.contentId, sessionId); }));
        }

        function OverlayHosts() {
          return h(React.Fragment, null,
            h('style', { 'data-side-questions-style': '' }, css),
            h(LiveStreamSelectionBar));
        }

        slot('shell.overlay', { id: ID + '/styles' }, OverlayHosts);
        slot('sidebar.right.pane.tab', { key: ID }, Draft);
        slot('sidebar.right.pane.tab.title', { key: ID }, TabTitle);
        slot('sidebar.right.pane.tab', { key: ID + '/legacy' }, LegacyDraft);
        slot('sidebar.right.tab.menu.item', { id: ID + '/menu', order: 20 }, TabMenuActions);
        slot('conversation.session.header.utilities', { id: 'sideq-new', order: 12 }, HeaderEntry);
        slot('conversation.chat.assistant-actions', { id: 'sideq-reply', order: 25 }, AssistantReplyAction);
        slot('conversation.input.right', { id: 'sideq-subagent-model', order: 10 }, SubagentModelControl);

        // 以 priority -10 接管 key='quote' 的划选菜单，确保同时呈现“Ask in Sidebar”与原生“Quote”
        slot('conversation.chat.text-interaction', { key: 'quote', priority: -10 }, QuoteAndSideSelectionBar);

        // 当环境未安装 dsh-message-quotes 时，保留兜底的 sideq-select 划选注册
        ctx.effect(() => ctx.uiConversation.interactions.register({
          id: 'sideq-select',
          onInteraction(req) {
            if (req.trigger !== 'selection') return;
            const binding = ctx.sessions.binding(req.sessionId);
            const session = binding?.session.getSnapshot();
            const quote = req.readText();
            if (session && !session.removed && (session.subagent === null || session.subagent.address?.mode === 'continuable')
              && typeof quote === 'string' && quote.trim()) {
              req.open();
            }
          },
        }));
        slot('conversation.chat.text-interaction', { key: 'sideq-select' }, QuoteAndSideSelectionBar);

        if (typeof ctx.inject === 'function') {
          ctx.inject(['shortcuts'], (scope) => {
            try {
              scope.effect(() => scope.shortcuts.register({
                id: 'sideQuestions.new',
                label: () => t('shortcutLabel'),
                aliases: ['side question', 'side chat', 'new side question'],
                defaults: {
                  'desktop:macos': { code: 'KeyL', modifiers: ['meta', 'shift'] },
                  'desktop:windows': { code: 'KeyL', modifiers: ['control', 'shift'] },
                  'desktop:linux': { code: 'KeyL', modifiers: ['control', 'shift'] },
                  'web:macos': { code: 'KeyL', modifiers: ['meta', 'shift'] },
                  'web:windows': { code: 'KeyL', modifiers: ['control', 'shift'] },
                },
                regions: ['page', 'editable'],
                modals: [],
                resolve: () => {
                  const sessionId = ctx.sidebarRight.mounted.getSnapshot();
                  if (!sessionId) return { status: 'blocked', reason: t('unavailable') };
                  return {
                    status: 'handled',
                    run: () => {
                      let quote = '';
                      try {
                        const sel = window.getSelection?.();
                        if (sel && !sel.isCollapsed) quote = sel.toString().trim();
                      } catch { /* ignore */ }
                      launch(sessionId, { quote, mode: 'tab' });
                    },
                  };
                },
              }), 'side-questions: shortcut');
            } catch { /* 快捷键注册冲突或不支持时不影响主插件运行 */ }
          });
        }
      },
    };
  },
});
return sideQuestionsDrafts;
})();
