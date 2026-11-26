// Side Questions 宿主路由服务：以浏览器已建立的 DSH 连接作为信任边界，Session ID 仅作为路由标识。
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const PREFIX = '/api/plugin/side-questions';
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_LIVE_CONTEXT_CHARS = 24000;
const MAX_IMAGES_PER_CREATE = 4;
const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

const requestKey = (sessionId, requestId) => JSON.stringify([sessionId, requestId]);
const validRow = row => row && typeof row.childId === 'string' && typeof row.label === 'string';

/*
 * Function Design: normalizeModelSelection
 * Validates and normalizes { provider, model, reasoningEffort? } model choices.
 *
 * +-------------+     +------------------------+     +--------------------+
 * | raw payload | --> | check provider + model | --> | normalized or null |
 * +-------------+     +------------------------+     +--------------------+
 */
function normalizeModelSelection(raw) {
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
}

/*
 * Function Design: normalizeImages
 * Validates an optional array of inline base64 images (max 4 images).
 *
 * +------------+     +--------------------------+     +---------------------+
 * | raw images | --> | check mediaType & base64 | --> | normalized[] | null |
 * +------------+     +--------------------------+     +---------------------+
 */
function normalizeImages(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_IMAGES_PER_CREATE) return null;
  const result = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    if (typeof item.mediaType !== 'string' || !ALLOWED_IMAGE_TYPES.has(item.mediaType)) return null;
    if (typeof item.data !== 'string' || !item.data.trim()) return null;
    result.push({
      mediaType: item.mediaType,
      data: item.data.trim(),
    });
  }
  return result;
}

/*
 * Function Design: restore
 * Restores persisted side-question rows, idempotency receipts, and child model overrides.
 *
 * +-----------+     +----------------------+     +------------------------------+
 * | JSON file | --> | parse v1/legacy json | --> | { rows, receipts, models }   |
 * +-----------+     +----------------------+     +------------------------------+
 */
function restore(file, logger) {
  const state = { rows: new Map(), receipts: new Map(), models: new Map() };
  if (!file) return state;
  try {
    const source = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!source || Array.isArray(source) || typeof source !== 'object') throw Error('invalid row map');
    // 兼容旧版平铺格式与新版带 version=1、receipts 与 models 的持久化格式
    const savedRows = source.version === 1 ? source.rows : source;
    if (!savedRows || Array.isArray(savedRows) || typeof savedRows !== 'object') throw Error('invalid row map');
    state.rows = new Map(Object.entries(savedRows).filter(([, rows]) => Array.isArray(rows)).map(([id, rows]) => [id, rows.filter(validRow)]));
    if (source.version === 1 && Array.isArray(source.receipts)) {
      for (const receipt of source.receipts) {
        if (receipt && typeof receipt.sessionId === 'string' && typeof receipt.requestId === 'string'
          && typeof receipt.fingerprint === 'string' && validRow(receipt.row)) {
          state.receipts.set(requestKey(receipt.sessionId, receipt.requestId), receipt);
        }
      }
    }
    if (source.version === 1 && source.models && !Array.isArray(source.models) && typeof source.models === 'object') {
      for (const [childId, rawSelection] of Object.entries(source.models)) {
        const normalized = normalizeModelSelection(rawSelection);
        if (childId && normalized) state.models.set(childId, normalized);
      }
    }
  } catch (e) {
    if (e.code !== 'ENOENT') logger.warn('side-questions: cannot read saved list: ' + e.message);
  }
  return state;
}

/*
 * Function Design: save
 * Atomically writes snapshot JSON to a temp file then renames over target path.
 *
 * +-------+     +------------+     +---------------+
 * | state | --> | write .tmp | --> | renameSync    |
 * +-------+     +------------+     +---------------+
 */
function save(file, state, logger) {
  if (!file) return;
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    const snapshot = {
      version: 1,
      rows: Object.fromEntries(state.rows),
      receipts: [...state.receipts.values()],
      models: Object.fromEntries(state.models),
    };
    fs.writeFileSync(tmp, JSON.stringify(snapshot), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    logger.warn('side-questions: list not saved: ' + e.message);
    try { fs.unlinkSync(tmp); } catch { /* 忽略临时文件不存在或已被替换的清理异常 */ }
  }
}

/*
 * Function Design: reply
 * Writes a JSON HTTP response if the socket/stream is still writable.
 *
 * +------+     +------------------+     +------------+
 * | res  | --> | destroyed/ended? | -no-> | write JSON |
 * +------+     +------------------+     +------------+
 */
function reply(res, status, value, extra = {}) {
  // 即使客户端连接提前断开，也不应丢弃已成功创建的子会话收据
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra });
  res.end(JSON.stringify(value));
}

function error(res, status, message, headers) { return reply(res, status, { ok: false, error: message }, headers); }

/*
 * Function Design: readBody
 * Reads and UTF-8 decodes a bounded JSON object body from an HTTP request stream.
 *
 * +-----+     +------------+     +------------+     +-------------+
 * | req | --> | size<=8MiB | --> | UTF-8 JSON | --> | plainObject |
 * +-----+     +------------+     +------------+     +-------------+
 */
async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BYTES) throw Object.assign(Error('Request body too large'), { status: 413 });
    chunks.push(chunk);
  }
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Expected JSON object');
  return value;
}

/*
 * Function Design: shortTitle
 * Collapses whitespace and truncates a title to 24 Unicode code points.
 */
function shortTitle(text) {
  const chars = Array.from(text.trim().replace(/\s+/gu, ' '));
  return chars.length > 24 ? chars.slice(0, 24).join('') + '…' : chars.join('');
}

/*
 * Function Design: extractTextFromMessageContent
 * Extracts plain text segments from DSH message content (string or part array).
 */
function extractTextFromMessageContent(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const part of content) {
    if (typeof part === 'string') {
      if (part.trim()) parts.push(part.trim());
    } else if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
      if (part.text.trim()) parts.push(part.text.trim());
    }
  }
  return parts.join('\n');
}

/*
 * Function Design: truncateTextKeepTail
 * Truncates long context while preserving the opening anchor and latest streaming tail.
 */
function truncateTextKeepTail(text, maxChars = MAX_LIVE_CONTEXT_CHARS) {
  const normalized = text.replace(/\r\n/gu, '\n').trim();
  if (normalized.length <= maxChars) return normalized;
  const headChars = Math.min(4000, Math.floor(maxChars * 0.2));
  const marker = '\n...[truncated]...\n';
  const tailChars = Math.max(256, maxChars - headChars - marker.length);
  return normalized.slice(0, headChars).trimEnd() + marker + normalized.slice(-tailChars).trimStart();
}

/*
 * Function Design: extractInFlightContext
 * Combines unsettled Host session events (after last turn/end) with client liveContext.
 *
 * +-----------------------+     +------------------------+     +-------------------+
 * | snapshotEvents > turn | --> | merge & deduplicate w/ | --> | bounded live text |
 * | + client liveContext  |     | client liveContext     |     | (or empty string) |
 * +-----------------------+     +------------------------+     +-------------------+
 */
function extractInFlightContext(parent, clientLiveContext) {
  const eventLines = [];
  try {
    const events = typeof parent?.session?.snapshotEvents === 'function' ? parent.session.snapshotEvents() : null;
    if (Array.isArray(events) && events.length > 0) {
      let lastEndIndex = -1;
      for (let i = events.length - 1; i >= 0; i--) {
        if (events[i]?.type === 'turn/end') {
          lastEndIndex = i;
          break;
        }
      }
      // 仅收集最后一个已结束轮次之后的未结算事件，避免与 fork 的历史种子重复
      const trailingEvents = events.slice(lastEndIndex + 1);
      for (const evt of trailingEvents) {
        if (!evt || typeof evt !== 'object') continue;
        if (evt.type === 'user/message') {
          const text = extractTextFromMessageContent(evt.data?.content);
          if (text) eventLines.push('User (in-flight): ' + text);
        } else if (evt.type === 'assistant/message') {
          const text = extractTextFromMessageContent(evt.data?.content);
          if (text) eventLines.push('Assistant (in-flight): ' + text);
        }
      }
    }
  } catch {
    // 快照读取异常时安全降级为仅使用客户端传入的实时上下文
  }

  const hostPart = eventLines.join('\n\n').trim();
  const clientPart = typeof clientLiveContext === 'string' ? clientLiveContext.trim() : '';

  if (!hostPart && !clientPart) return '';
  if (!hostPart) return truncateTextKeepTail(clientPart);
  if (!clientPart) return truncateTextKeepTail(hostPart);
  if (clientPart.includes(hostPart)) return truncateTextKeepTail(clientPart);
  if (hostPart.includes(clientPart)) return truncateTextKeepTail(hostPart);
  return truncateTextKeepTail(hostPart + '\n\n' + clientPart);
}

/*
 * Function Design: composePromptWithLiveContext
 * Prepends live in-flight generation context before the user's side question when non-empty.
 */
function composePromptWithLiveContext(prompt, inFlightText) {
  if (!inFlightText) return prompt;
  return `[In-flight main conversation context (currently generating / unsettled turn)]\n${inFlightText}\n\n[Side question]\n${prompt}`;
}

/*
 * Function Design: resolveParentAgent
 * Resolves a live parent Agent directly or cold-resumes it via sessionController.
 *
 * +-----------+     +--------------+     +---------------------------+
 * | sessionId | --> | agents.get() | -no-> | sessionController.resolve |
 * +-----------+     +--------------+     +---------------------------+
 *                          | yes                       |
 *                          v                           v
 *                     { ok, agent }          mapped 404 / 503 / 502
 */
async function resolveParentAgent(ctx, sessionId) {
  const live = ctx.agents.get(sessionId);
  if (live && live.session?.id === sessionId) {
    return { ok: true, agent: live };
  }
  // 优先通过 sessionController 冷恢复尚未激活的历史主会话，避免打开旧会话报 404
  const controller = typeof ctx.get === 'function' ? ctx.get('sessionController') : ctx.sessionController;
  if (!controller || typeof controller.resolveAgent !== 'function') {
    return { ok: false, status: 404, message: 'No live agent for this session; open it first' };
  }
  try {
    const resolved = await controller.resolveAgent(sessionId);
    if (resolved && 'agent' in resolved && resolved.agent?.session?.id === sessionId) {
      return { ok: true, agent: resolved.agent };
    }
    const code = resolved?.error?.code;
    if (code === 'session/not-found') {
      return { ok: false, status: 404, message: 'No live agent for this session; open it first' };
    }
    if (code === 'session/agent-busy' || code === 'session/writer-held') {
      return { ok: false, status: 503, message: 'Session is busy; please retry shortly' };
    }
    return { ok: false, status: 502, message: resolved?.error?.message || 'Failed to activate parent session' };
  } catch (e) {
    return { ok: false, status: 502, message: e?.message ?? String(e) };
  }
}

/*
 * Function Design: buildLlmCatalog
 * Reads live providers, models, image capability, and reasoning effort metadata from Host ctx.llm.
 *
 * +---------+     +---------------+     +-------------------------------+
 * | ctx.llm | --> | listProviders | --> | { groups, failures } isolated |
 * +---------+     +---------------+     +-------------------------------+
 */
async function buildLlmCatalog(llm) {
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    return { groups: [], failures: [] };
  }
  const providers = llm.listProviders() || [];
  const results = await Promise.all(providers.map(async (provider) => {
    try {
      const models = await llm.listModels(provider.id);
      const entries = await Promise.all((models || []).map(async (model) => {
        let reasoning;
        let supportsImage = true;
        try {
          const resolved = typeof llm.resolveModelInfo === 'function'
            ? await llm.resolveModelInfo(provider.id, model.id)
            : null;
          // 当后端显式声明了 inputModalities 时，据此判断模型是否支持图片输入
          if (resolved && Array.isArray(resolved.inputModalities)) {
            supportsImage = resolved.inputModalities.includes('image');
          }
          if (resolved?.reasoning) {
            reasoning = {
              efforts: (resolved.reasoning.efforts || []).map(e => ({
                id: e.id,
                name: e.name,
                ...(e.description === undefined ? {} : { description: e.description }),
              })),
              ...(resolved.reasoning.defaultEffort === undefined ? {} : { defaultEffort: resolved.reasoning.defaultEffort }),
            };
          }
        } catch { /* 单个模型元信息解析失败时不阻塞整个目录 */ }
        return {
          id: model.id,
          name: model.name,
          supportsImage,
          ...(model.description === undefined ? {} : { description: model.description }),
          ...(reasoning === undefined ? {} : { reasoning }),
          ...(model.badge === undefined ? {} : { badge: model.badge }),
        };
      }));
      return {
        kind: 'group',
        group: { id: provider.id, name: provider.name, models: entries },
      };
    } catch (e) {
      return {
        kind: 'failure',
        failure: {
          id: provider.id,
          name: provider.name,
          message: e?.message ?? String(e),
        },
      };
    }
  }));
  const groups = results.filter(r => r.kind === 'group' && r.group.models.length > 0).map(r => r.group);
  const failures = results.filter(r => r.kind === 'failure').map(r => r.failure);
  return { groups, failures };
}

/*
 * Function Design: validateModelAgainstLlm
 * Ensures the requested provider/model exists and passes llm.resolveCallConfig.
 */
async function validateModelAgainstLlm(llm, selection) {
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    return { ok: true };
  }
  try {
    const providers = llm.listProviders() || [];
    if (!providers.some(p => p.id === selection.provider)) {
      return { ok: false, message: 'Selected provider is unavailable' };
    }
    const models = await llm.listModels(selection.provider);
    if (!Array.isArray(models) || !models.some(m => m.id === selection.model)) {
      return { ok: false, message: 'Selected model is unavailable' };
    }
    if (typeof llm.resolveCallConfig === 'function') {
      await llm.resolveCallConfig(selection);
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, message: e?.message ?? String(e) };
  }
}

export const inject = ['agents', 'subagents', 'connection', 'webServer'];

/*
 * Function Design: apply
 * Registers HTTP endpoints (/create, /list, /forget, /clear, /models, /select-model)
 * and cold-resume model override listener.
 *
 * +----------+     +---------------+     +----------------------------------+
 * | HTTP/Evt | --> | auth + parse  | --> | create/list/forget/models/select |
 * +----------+     +---------------+     +----------------------------------+
 */
export function apply(ctx, config) {
  const provider = config?.provider ?? 'fork';
  const file = process.env.DSH_HOME ? path.join(process.env.DSH_HOME, 'side-questions.json') : null;
  const state = restore(file, ctx.logger);
  const { rows, receipts, models } = state;
  const inFlight = new Map();
  const pending = new Set();
  let disposed = false;

  const getService = (name) => (typeof ctx.get === 'function' ? ctx.get(name) : ctx[name]);

  // 当已配置模型覆盖的侧边子代理冷恢复或刚创建时，自动把持久化的模型选择同步到新 Agent 实例
  if (typeof ctx.on === 'function') {
    ctx.effect(() => ctx.on('agent/created', ({ agent }) => {
      const override = agent?.id ? models.get(agent.id) : undefined;
      if (override && typeof agent.model?.select === 'function') {
        try {
          agent.model.select(override);
        } catch (e) {
          ctx.logger.warn('side-questions: failed to apply model override: ' + (e?.message ?? String(e)));
        }
      }
    }), 'side-questions: subagent model override');
  }

  function route(name, action) {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: `${PREFIX}/${name}`,
      async handler(req, res) {
        // 与 DSH 官方路由一致：必须先过宿主连接准入检查，不可跳过 Origin/Cookie 校验
        const rejection = ctx.connection.requestRejection(req);
        if (rejection !== undefined) return error(res, rejection, 'DSH browser authorization required');
        if (req.method !== 'POST') return error(res, 405, 'POST required', { allow: 'POST' });
        const contentType = req.headers['content-type'];
        if (typeof contentType !== 'string' || contentType.split(';')[0].trim().toLowerCase() !== 'application/json') {
          return error(res, 415, 'application/json required');
        }
        let body;
        try { body = await readBody(req); } catch (e) { return error(res, e.status ?? 400, 'Invalid JSON request: ' + e.message); }
        if (disposed) return error(res, 503, 'Plugin is unloading');
        if (typeof body.sessionId !== 'string' || !body.sessionId.trim()) return error(res, 400, 'sessionId is required');
        return action(body, res);
      },
    }), `side-questions: ${name}`);
  }

  ctx.effect(() => async () => {
    disposed = true;
    for (const operation of pending) operation.controller.abort();
    // 仅中止尚未发布的启动流程；已被 DSH 接纳的子会话必须保留其收据并完成落盘
    await Promise.allSettled([...pending].map(operation => operation.done));
  }, 'side-questions: cancel pending creation');

  function computeFingerprint(prompt, label, liveContext, modelSelection, images) {
    const liveKey = typeof liveContext === 'string' ? liveContext.trim() : '';
    const hasModel = Boolean(modelSelection);
    const hasImages = Array.isArray(images) && images.length > 0;
    if (!liveKey && !hasModel && !hasImages) {
      return createHash('sha256').update(JSON.stringify([prompt, label ?? null])).digest('hex');
    }
    const imageDigests = hasImages
      ? images.map(img => createHash('sha256').update(img.mediaType + ':' + img.data).digest('hex'))
      : null;
    return createHash('sha256')
      .update(JSON.stringify([prompt, label ?? null, liveKey || null, modelSelection ?? null, imageDigests]))
      .digest('hex');
  }

  async function create({ sessionId, prompt, label, liveContext }, parent, controller, fingerprint, requestId, normalizedModel, normalizedImages) {
    let started;
    const title = shortTitle(typeof label === 'string' && label.trim() ? label : prompt);
    const inFlightText = extractInFlightContext(parent, liveContext);
    const finalPrompt = composePromptWithLiveContext(prompt, inFlightText);

    // 准备图文内容块，若有图片附件则优先交由宿主 attachments 服务接纳
    let promptBlocks = [
      ...normalizedImages.map(img => ({ type: 'image', mediaType: img.mediaType, data: img.data })),
      { type: 'text', text: finalPrompt },
    ];
    if (normalizedImages.length > 0) {
      const attachmentsSvc = getService('attachments');
      if (attachmentsSvc && typeof attachmentsSvc.admitPromptContent === 'function') {
        try {
          promptBlocks = await attachmentsSvc.admitPromptContent(promptBlocks);
        } catch (e) {
          return { status: 400, value: { ok: false, error: e?.message ?? 'Invalid image attachment' } };
        }
      }
    }

    // 若携带图片且能解析目标模型能力，预先拒绝纯文本模型，避免创建后再回滚子代理
    if (normalizedImages.length > 0) {
      const llm = getService('llm');
      const targetModel = normalizedModel
        ?? normalizeModelSelection(parent?.model?.current?.())
        ?? normalizeModelSelection(parent?.options);
      if (targetModel && llm && typeof llm.resolveModelInfo === 'function') {
        try {
          const info = await llm.resolveModelInfo(targetModel.provider, targetModel.model, controller.signal);
          if (Array.isArray(info?.inputModalities) && !info.inputModalities.includes('image')) {
            return {
              status: 400,
              value: {
                ok: false,
                code: 'MODEL_DOES_NOT_SUPPORT_IMAGES',
                model: targetModel.model,
                error: `Model "${targetModel.model}" does not support image input.`,
              },
            };
          }
        } catch { /* 能力探针异常时继续交由 startActivation 兜底校验 */ }
      }
    }

    try {
      const maxDepth = ctx.subagents.resolveMaxDepth();
      started = await ctx.subagents.startActivation({
        provider,
        parent,
        label: title,
        prompt: promptBlocks,
        signal: controller.signal,
        delivery: 'caller',
        maxDepth,
        ...(normalizedModel ? { agentOptions: normalizedModel } : {}),
      });
    } catch (e) {
      // 将 DSH 子代理域特定异常映射为结构化 HTTP 状态码与错误码，便于前端精准中文提示
      const code = e?.code || (e?.name === 'SubagentDepthError' ? 'SubagentDepthError' : '');
      if (code === 'MODEL_DOES_NOT_SUPPORT_IMAGES') {
        return {
          status: 400,
          value: {
            ok: false,
            code: 'MODEL_DOES_NOT_SUPPORT_IMAGES',
            ...(normalizedModel ? { model: normalizedModel.model } : {}),
            error: e?.message ?? 'Selected model does not support image input.',
          },
        };
      }
      if (code === 'ACTIVATION_LIMIT_REACHED') {
        return {
          status: 429,
          value: { ok: false, code: 'ACTIVATION_LIMIT_REACHED', error: e?.message ?? 'Active subagent limit reached.' },
        };
      }
      if (code === 'SubagentDepthError') {
        return {
          status: 400,
          value: { ok: false, code: 'MAX_DEPTH_EXCEEDED', error: e?.message ?? 'Subagent delegation depth exceeded.' },
        };
      }
      // startActivation 仅在未发布前拒绝，此时底层状态已回滚
      return {
        status: disposed ? 503 : 502,
        value: { ok: false, ...(code ? { code } : {}), error: e?.message ?? String(e) },
      };
    }
    started.result?.catch?.(e => ctx.logger.warn('side-questions: child settlement failed: ' + (e?.message ?? String(e))));
    if (normalizedModel) {
      models.set(started.childId, normalizedModel);
      try {
        ctx.agents.get(started.childId)?.model?.select?.(normalizedModel);
      } catch { /* 创建时已通过 agentOptions 传递，失败不阻塞返回 */ }
    }
    const row = { childId: started.childId, name: started.name, label: title, createdAt: new Date().toISOString() };
    const list = rows.get(sessionId) ?? [];
    list.push(row);
    rows.set(sessionId, list);
    if (requestId !== undefined) {
      receipts.set(requestKey(sessionId, requestId), { sessionId, requestId, fingerprint, row });
    }
    save(file, state, ctx.logger);
    return { status: 200, value: { ok: true, ...row } };
  }

  route('create', async (body, res) => {
    const { sessionId, prompt, label, requestId, liveContext } = body;
    if (typeof prompt !== 'string' || !prompt.trim()) return error(res, 400, 'prompt is required');
    if (label !== undefined && typeof label !== 'string') return error(res, 400, 'label must be a string');
    if (liveContext !== undefined && typeof liveContext !== 'string') return error(res, 400, 'liveContext must be a string');
    if (requestId !== undefined && (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId))) {
      return error(res, 400, 'requestId must contain 1-128 letters, digits, underscores or hyphens');
    }
    let normalizedModel = null;
    if (body.modelSelection !== undefined && body.modelSelection !== null) {
      normalizedModel = normalizeModelSelection(body.modelSelection);
      if (!normalizedModel) return error(res, 400, 'Invalid modelSelection');
    }
    const normalizedImages = normalizeImages(body.images);
    if (normalizedImages === null) return error(res, 400, 'Invalid images payload');

    // 哈希原始请求载荷而非截断后的标题，保证幂等重试校验严格准确
    const fingerprint = computeFingerprint(prompt, label, liveContext, normalizedModel, normalizedImages);
    const key = requestId === undefined ? undefined : requestKey(sessionId, requestId);
    const previous = key === undefined ? undefined : receipts.get(key) ?? inFlight.get(key);
    if (previous) {
      if (previous.fingerprint !== fingerprint) return error(res, 409, 'requestId already used with different prompt or label');
      if (previous.row) return reply(res, 200, { ok: true, ...previous.row });
      const outcome = await previous.done;
      return reply(res, outcome.status, outcome.value);
    }
    if (!ctx.subagents.getProvider(provider)) return error(res, 503, 'Fork provider unavailable');
    if (normalizedModel) {
      const llm = getService('llm');
      const check = await validateModelAgainstLlm(llm, normalizedModel);
      if (disposed) return error(res, 503, 'Plugin is unloading');
      if (!check.ok) return error(res, 400, check.message);
    }

    const resolvedParent = await resolveParentAgent(ctx, sessionId);
    if (disposed) return error(res, 503, 'Plugin is unloading');
    if (!resolvedParent.ok) return error(res, resolvedParent.status, resolvedParent.message);
    // 异步冷恢复期间可能有并发的相同 requestId 已经进入或完成，需再次检查去重表
    const racedPrevious = key === undefined ? undefined : receipts.get(key) ?? inFlight.get(key);
    if (racedPrevious) {
      if (racedPrevious.fingerprint !== fingerprint) return error(res, 409, 'requestId already used with different prompt or label');
      if (racedPrevious.row) return reply(res, 200, { ok: true, ...racedPrevious.row });
      const outcome = await racedPrevious.done;
      return reply(res, outcome.status, outcome.value);
    }

    const operation = { controller: new AbortController(), fingerprint };
    // 先占位再让出控制权，确保同 key 并发去重而不同 key 可并行创建
    operation.done = create(
      body,
      resolvedParent.agent,
      operation.controller,
      fingerprint,
      requestId,
      normalizedModel,
      normalizedImages,
    ).finally(() => {
      pending.delete(operation);
      if (key !== undefined) inFlight.delete(key);
    });
    pending.add(operation);
    if (key !== undefined) inFlight.set(key, operation);
    const outcome = await operation.done;
    return reply(res, outcome.status, outcome.value);
  });

  route('list', ({ sessionId }, res) => reply(res, 200, { ok: true, items: rows.get(sessionId) ?? [] }));

  route('forget', ({ sessionId, childId }, res) => {
    if (typeof childId !== 'string' || !childId.trim()) return error(res, 400, 'childId is required');
    const list = rows.get(sessionId);
    const at = list?.findIndex(row => row.childId === childId) ?? -1;
    if (at < 0) return error(res, 404, 'No such side question row');
    list.splice(at, 1);
    if (!list.length) rows.delete(sessionId);
    // 隐藏列表项后保留去重收据，避免旧请求重试时意外重复创建子会话
    save(file, state, ctx.logger);
    return reply(res, 200, { ok: true });
  });

  route('clear', ({ sessionId }, res) => {
    rows.delete(sessionId);
    // 清空侧栏历史记录时同样保留去重收据
    save(file, state, ctx.logger);
    return reply(res, 200, { ok: true });
  });

  route('models', async (body, res) => {
    const { sessionId, childId } = body;
    if (childId !== undefined && (typeof childId !== 'string' || !childId.trim())) {
      return error(res, 400, 'childId must be a non-empty string');
    }
    const llm = getService('llm');
    const defaultModelSvc = getService('agentDefaultModel');
    const catalog = await buildLlmCatalog(llm);
    if (disposed) return error(res, 503, 'Plugin is unloading');

    const defaultSelection = typeof defaultModelSvc?.currentSelection === 'function'
      ? (normalizeModelSelection(defaultModelSvc.currentSelection()) ?? null)
      : null;

    let current = null;
    if (childId) {
      current = models.get(childId) ?? normalizeModelSelection(ctx.agents.get(childId)?.model?.current?.()) ?? null;
    }
    if (!current) {
      const parentLive = ctx.agents.get(sessionId);
      current = normalizeModelSelection(parentLive?.model?.current?.()) ?? null;
      if (!current) {
        const controller = getService('sessionController');
        if (controller && typeof controller.resolveAgent === 'function') {
          try {
            const resolved = await controller.resolveAgent(sessionId);
            if (resolved && 'agent' in resolved) {
              current = normalizeModelSelection(resolved.agent?.model?.current?.()) ?? null;
            }
          } catch { /* 冷读取父会话模型失败时回退全局默认模型 */ }
        }
      }
    }
    if (!current) current = defaultSelection;

    return reply(res, 200, {
      ok: true,
      current,
      default: defaultSelection,
      groups: catalog.groups,
      failures: catalog.failures,
    });
  });

  route('select-model', async (body, res) => {
    const { childId, provider: prov, model, reasoningEffort } = body;
    if (typeof childId !== 'string' || !childId.trim()) return error(res, 400, 'childId is required');
    const selected = normalizeModelSelection({ provider: prov, model, reasoningEffort });
    if (!selected) return error(res, 400, 'Invalid model selection');

    const llm = getService('llm');
    const check = await validateModelAgainstLlm(llm, selected);
    if (disposed) return error(res, 503, 'Plugin is unloading');
    if (!check.ok) return error(res, 400, check.message);

    models.set(childId.trim(), selected);
    save(file, state, ctx.logger);

    const liveChild = ctx.agents.get(childId.trim());
    if (liveChild && typeof liveChild.model?.select === 'function') {
      try {
        liveChild.model.select(selected);
      } catch (e) {
        ctx.logger.warn('side-questions: live child model.select failed: ' + (e?.message ?? String(e)));
      }
    }
    return reply(res, 200, { ok: true, selected });
  });
}
