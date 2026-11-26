// 宿主路由单元测试：在独立临时 DSH_HOME 中使用模拟 DSH 服务验证真实 HTTP 路由处理器。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { apply } from '../index.js';

/*
 * Function Design: harness
 * Builds an isolated mock DSH Host context with controllable startup gates, LLM catalog,
 * event bus, attachments, and optional cold-resume controller.
 *
 * +---------------+     +-------------------+     +----------------------------------+
 * | temp DSH_HOME | --> | mock ctx + gates  | --> | apply() / emit / close / cleanup |
 * +---------------+     +-------------------+     +----------------------------------+
 */
function harness(options = {}) {
  const originalHome = process.env.DSH_HOME;
  const tempHome = mkdtempSync(path.join(tmpdir(), 'sideq-test-'));
  process.env.DSH_HOME = tempHome;
  const routes = new Map(), disposers = [], starts = [], gates = [];
  const listeners = new Map();
  const liveAgents = new Map(options.liveAgents ?? [['parent', { session: { id: 'parent' } }]]);
  const services = {
    sessionController: options.sessionController,
    llm: options.llm,
    agentDefaultModel: options.agentDefaultModel,
    attachments: options.attachments,
  };
  const ctx = {
    effect: factory => { const dispose = factory(); disposers.push(dispose); },
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    agents: { get: id => liveAgents.get(id) },
    get: name => services[name],
    on: (event, cb) => {
      const set = listeners.get(event) ?? new Set();
      set.add(cb);
      listeners.set(event, set);
      return () => set.delete(cb);
    },
    connection: {
      requestRejection: req => req.headers.cookie !== 'test-owner' ? 401 : req.headers.origin !== 'test-origin' ? 403 : undefined,
    },
    webServer: {
      register: route => {
        routes.set(route.path.split('/').at(-1), route.handler);
        return () => routes.delete(route.path.split('/').at(-1));
      },
    },
    subagents: {
      getProvider: () => ({}),
      resolveMaxDepth: () => 1,
      startActivation: spec => {
        starts.push(spec);
        const id = starts.length;
        return new Promise((resolve, reject) => {
          let settled = false;
          gates.push({
            get settled() { return settled; },
            ready: () => { settled = true; resolve({ childId: `id-${id}`, name: `agent-${id}`, result: Promise.resolve() }); },
            reject: error => { settled = true; reject(error); },
          });
        });
      },
    },
  };
  async function close() {
    const pendingDisposals = [];
    while (disposers.length) pendingDisposals.push(disposers.pop()());
    await Promise.all(pendingDisposals);
  }
  function emit(event, payload) {
    for (const cb of listeners.get(event) ?? []) cb(payload);
  }
  return {
    ctx, routes, starts, gates, liveAgents, emit,
    apply: () => apply(ctx),
    close,
    cleanup: async () => {
      const closing = close();
      // 测试清理时主动拒绝未完成的异步门控，防止测试进程挂起
      for (const gate of gates) if (!gate.settled) gate.reject(Error('test cleanup'));
      try { await closing; } finally {
        if (originalHome === undefined) delete process.env.DSH_HOME;
        else process.env.DSH_HOME = originalHome;
        rmSync(tempHome, { recursive: true, force: true });
      }
    },
  };
}

/*
 * Function Design: requester
 * Simulates authorized or unauthorized HTTP POST/GET requests against registered route handlers.
 */
function requester(routes) {
  return async (route, body, headers = {}, method = 'POST', response = {}) => {
    const req = Readable.from([Buffer.from(JSON.stringify({ sessionId: 'parent', ...body }))]);
    req.method = method;
    req.headers = { cookie: 'test-owner', origin: 'test-origin', 'content-type': 'application/json; charset=utf-8', ...headers };
    const res = Object.assign(response, { writeHead(status) { this.status = status; }, end(s) { this.body = JSON.parse(s); } });
    await routes.get(route)(req, res);
    return res;
  };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

// 测试目的：验证授权校验、UTF-8 并发创建、乱序完成、列表持久化与单条隐藏接口。
// 测试方法：依次发送未授权/非法请求检查拦截码，再并发触发两条含中文和 Emoji 的创建并乱序 ready，重载后查询与 forget。
// 预期结果：非法请求分别返回 401/403/405/415，两条并发创建正确保留完整 UTF-8 原文并按完成顺序落盘，forget 能移除指定行。
test('authorized independent forks preserve UTF-8 prompts, out-of-order completion, persistence and forget', async () => {
  const h = harness();
  const post = requester(h.routes);
  try {
    h.apply();
    for (const action of ['create', 'list', 'forget', 'clear', 'models', 'select-model']) {
      assert.equal((await post(action, {}, { cookie: '' })).status, 401, `${action} should reject missing cookie with 401`);
      assert.equal((await post(action, {}, { origin: 'other' })).status, 403, `${action} should reject foreign origin with 403`);
      assert.equal((await post(action, {}, {}, 'GET')).status, 405, `${action} should reject GET method with 405`);
      assert.equal((await post(action, {}, { 'content-type': 'text/plain' })).status, 415, `${action} should reject non-JSON content-type with 415`);
    }
    assert.equal(h.starts.length, 0, 'no subagent activation should start before valid create request');
    const first = post('create', { prompt: '解释：第一段🚲' });
    const second = post('create', { prompt: '请总结第二段：汉字' });
    await tick();
    assert.equal(h.gates.length, 2, 'two concurrent creates should enqueue two activation gates');
    h.gates[1].ready();
    const secondResult = await second;
    h.gates[0].ready();
    await first;
    assert.deepEqual(
      h.starts.map(x => [x.prompt[0].text, x.maxDepth, x.delivery]),
      [['解释：第一段🚲', 1, 'caller'], ['请总结第二段：汉字', 1, 'caller']],
      'both UTF-8 prompts should reach startActivation intact',
    );
    assert.equal(secondResult.body.childId, 'id-2', 'second completion should return childId id-2');
    await h.close();
    h.apply();
    assert.deepEqual(
      (await post('list', {})).body.items.map(x => [x.childId, x.label]),
      [['id-2', '请总结第二段：汉字'], ['id-1', '解释：第一段🚲']],
      'persisted rows should survive plugin reload in completion order',
    );
    assert.equal((await post('forget', { childId: 'id-2' })).status, 200, 'forget should remove existing row and return 200');
  } finally { await h.cleanup(); }
});

// 测试目的：验证 requestId 并发与重载幂等去重、参数冲突拦截及 forget/clear 后保留收据。
// 测试方法：用同一 requestId 同时发起两次创建和一次篡改正文请求，随后分别执行 forget、clear 与插件重载再重试。
// 预期结果：并发重复只启动一次子代理，篡改正文返回 409，forget/clear 后相同 requestId 仍回放原 childId。
test('requestId deduplicates concurrent and post-reload retries; conflicts reject', async () => {
  const h = harness();
  const post = requester(h.routes);
  try {
    h.apply();
    const body = { requestId: 'draft-1_uuid', prompt: 'retry me', label: 'Frozen title' };
    const first = post('create', body), duplicate = post('create', body);
    const conflict = post('create', { ...body, prompt: 'edited after send' });
    await tick();
    assert.equal(h.starts.length, 1, 'only one startup should run for the stable requestId');
    assert.equal((await conflict).status, 409, 'conflicting payload on same requestId should return 409');
    h.gates[0].ready();
    const [created, retried] = await Promise.all([first, duplicate]);
    assert.equal(created.body.childId, 'id-1', 'initial create should return id-1');
    assert.deepEqual(retried.body, created.body, 'concurrent duplicate should receive identical response body');

    await h.close();
    h.apply();
    assert.deepEqual((await post('forget', { childId: 'id-1' })).body, { ok: true }, 'forget should return ok:true');
    const afterForget = await post('create', body);
    assert.equal(afterForget.body.childId, 'id-1', 'create retry after forget should replay id-1');
    assert.equal(h.starts.length, 1, 'forget hides row but retains the retry receipt');
    assert.deepEqual((await post('clear', {})).body, { ok: true }, 'clear should return ok:true');
    assert.equal((await post('list', {})).body.items.length, 0, 'list after clear should be empty');
    await h.close();
    h.apply();
    assert.equal((await post('create', body)).body.childId, 'id-1', 'receipt should survive clear and reload');
    assert.equal(h.starts.length, 1, 'successful receipt prevents recreation after clear and reload');
    assert.equal((await post('create', { ...body, label: 'different' })).status, 409, 'label mismatch on same requestId must return 409');
  } finally { await h.cleanup(); }
});

// 测试目的：验证响应断开后客户端重连找回仍严格受 DSH 鉴权保护。
// 测试方法：在启动挂起时将响应流置为 destroyed=true，重载插件后分别用过期 Cookie、错误 Origin 与合法凭据重试。
// 预期结果：断连响应无写入；未授权和跨源请求返回 401/403 且不泄露 childId；合法恢复后返回原 id-1 且不二次启动。
test('disconnected successful response retries require authorization and recover the original child after reload', async () => {
  const h = harness();
  const post = requester(h.routes);
  try {
    h.apply();
    const body = { requestId: 'lost-response-auth-retry', prompt: 'keep this accepted child', label: 'Original child' };
    const response = { destroyed: false };
    const first = post('create', body, {}, 'POST', response);
    await tick();
    assert.equal(h.starts.length, 1, 'startup is pending when the client disconnects');
    response.destroyed = true;
    h.gates[0].ready();
    assert.equal(await first, response, 'route handler should return the response object');
    assert.equal(response.status, undefined, 'a disconnected response receives no headers');
    assert.equal(response.body, undefined, 'a disconnected response receives no success body');

    await h.close();
    h.apply();
    const unauthorized = await post('create', body, { cookie: 'expired-cookie' });
    assert.equal(unauthorized.status, 401, 'expired cookie retry should fail with 401');
    assert.equal(unauthorized.body.ok, false, '401 body should have ok:false');
    assert.equal(unauthorized.body.childId, undefined, 'authorization applies before receipt replay');
    assert.equal(h.starts.length, 1, 'an unauthorized retry must not start another child');

    const forbidden = await post('create', body, { origin: 'different-origin' });
    assert.equal(forbidden.status, 403, 'wrong origin retry should fail with 403');
    assert.equal(forbidden.body.ok, false, '403 body should have ok:false');
    assert.equal(forbidden.body.childId, undefined, 'origin rejection must not expose the saved receipt');
    assert.equal(h.starts.length, 1, 'a forbidden retry must not start another child');

    const recovered = await post('create', body);
    assert.equal(recovered.status, 200, 'authorized retry should succeed with 200');
    assert.equal(recovered.body.ok, true, 'authorized retry should return ok:true');
    assert.equal(recovered.body.childId, 'id-1', 'authorized retry should return original id-1');
    assert.equal(h.starts.length, 1, 'restored authorization replays the original successful receipt');
  } finally { await h.cleanup(); }
});

// 测试目的：验证启动失败时不写入去重收据，允许同一 requestId 重新创建。
// 测试方法：先让第一次 startActivation 拒绝并检查 502，随后用同一 payload 重试并放行。
// 预期结果：首次返回 502，重试后触发第二次启动并返回新子会话 id-2。
test('failed startup leaves no receipt and an identical retry can create', async () => {
  const h = harness();
  const post = requester(h.routes);
  try {
    h.apply();
    const body = { requestId: 'retry-after-failure', prompt: 'retry startup' };
    const failed = post('create', body);
    await tick();
    h.gates[0].reject(Error('mock offline'));
    assert.equal((await failed).status, 502, 'failed startActivation should return 502');
    const retry = post('create', body);
    await tick();
    assert.equal(h.starts.length, 2, 'retry after startup failure should invoke a second startActivation');
    h.gates[1].ready();
    assert.equal((await retry).body.childId, 'id-2', 'retried startup should return id-2');
  } finally { await h.cleanup(); }
});

// 测试目的：验证插件卸载时中止未发布的启动并等待其安全退出。
// 测试方法：发起创建并挂起，在卸载过程中触发拒绝，重启插件后检查列表。
// 预期结果：AbortSignal 被触发，请求返回 503，列表不残留脏数据。
test('unload aborts unpublished startup and waits for failure to settle', async () => {
  const h = harness();
  const post = requester(h.routes);
  try {
    h.apply();
    const pending = post('create', { prompt: 'pending' });
    await tick();
    const unloading = h.close();
    assert.ok(h.starts[0].signal.aborted, 'unload should abort pending activation signal');
    h.gates[0].reject(Error('disposed'));
    await unloading;
    assert.equal((await pending).status, 503, 'aborted startup during unload should return 503');
    h.apply();
    assert.equal((await post('list', {})).body.items.length, 0, 'failed startup during unload must not persist any row');
  } finally { await h.cleanup(); }
});

// 测试目的：验证插件卸载等待已被 DSH 接纳的子会话并持久化收据。
// 测试方法：在卸载开始后让启动门控成功，重载两次后再用同一 requestId 重试。
// 预期结果：卸载过程等待落盘完成，重载后重试直接回放 id-1。
test('unload waits for a successful accepted child and persists its retry receipt', async () => {
  const h = harness();
  const post = requester(h.routes);
  try {
    h.apply();
    const body = { requestId: 'unload-race', prompt: 'accepted while unloading' };
    const pending = post('create', body);
    await tick();
    const unloading = h.close();
    assert.ok(h.starts[0].signal.aborted, 'unload sends abort signal to activation');
    h.gates[0].ready();
    await unloading;
    assert.equal((await pending).body.childId, 'id-1', 'accepted child should return id-1 despite unload race');

    h.apply();
    await h.close();
    h.apply();
    assert.equal((await post('create', body)).body.childId, 'id-1', 'persisted receipt should replay id-1 after reload');
    assert.equal(h.starts.length, 1, 'the successful receipt prevents recreation after reload');
  } finally { await h.cleanup(); }
});

// 测试目的：验证冷历史主会话（未在 ctx.agents 激活）能够自动通过 sessionController 恢复并创建侧边对话。
// 测试方法：构造不在 liveAgents 中的冷会话，提供 mock sessionController.resolveAgent 分别测试成功恢复、not-found(404) 和 busy(503)。
// 预期结果：冷会话成功恢复后正常创建 id-1；未找到映射 404；繁忙状态映射 503。
test('cold parent session auto-resumes via sessionController and maps resolution errors', async () => {
  const coldAgent = { session: { id: 'cold-parent' } };
  const h = harness({
    liveAgents: [],
    sessionController: {
      async resolveAgent(id) {
        if (id === 'cold-parent') return { agent: coldAgent };
        if (id === 'missing-parent') return { error: { code: 'session/not-found', message: 'missing' } };
        if (id === 'busy-parent') return { error: { code: 'session/writer-held', message: 'held' } };
        return { error: { code: 'gateway/internal', message: 'boom' } };
      },
    },
  });
  const post = requester(h.routes);
  try {
    h.apply();
    assert.equal((await post('create', { sessionId: 'missing-parent', prompt: 'hi' })).status, 404, 'missing cold session should return 404');
    assert.equal((await post('create', { sessionId: 'busy-parent', prompt: 'hi' })).status, 503, 'held writer session should return 503');
    const creating = post('create', { sessionId: 'cold-parent', prompt: 'explain cold session' });
    await tick();
    assert.equal(h.starts.length, 1, 'resolved cold parent should trigger startActivation');
    assert.equal(h.starts[0].parent, coldAgent, 'startActivation should receive the resumed cold parent agent');
    h.gates[0].ready();
    const res = await creating;
    assert.equal(res.status, 200, 'cold parent side question creation should succeed with 200');
    assert.equal(res.body.childId, 'id-1', 'cold parent creation should return childId id-1');
  } finally { await h.cleanup(); }
});

// 测试目的：验证主对话正在流式生成时，宿主能合并 turn/end 之后未结算事件与客户端 liveContext。
// 测试方法：为主 Agent 注入带 turn/end 及后续未结算事件的 snapshotEvents，并传入客户端实时采集的 liveContext。
// 预期结果：传给子代理的提示词自动包含未结算上下文与客户端实时片段，且已结算历史不会重复拼接。
test('in-flight generating turns and client liveContext are merged into the side question prompt', async () => {
  const streamingParent = {
    session: {
      id: 'parent',
      snapshotEvents: () => [
        { type: 'user/message', seq: 0, data: { content: [{ type: 'text', text: 'old settled user turn' }] } },
        { type: 'turn/end', seq: 1, data: {} },
        { type: 'user/message', seq: 2, data: { content: [{ type: 'text', text: 'current generating question' }] } },
        { type: 'assistant/message', seq: 3, data: { content: [{ type: 'text', text: 'partial settled step' }] } },
      ],
    },
  };
  const h = harness({ liveAgents: [['parent', streamingParent]] });
  const post = requester(h.routes);
  try {
    h.apply();
    const pending = post('create', {
      requestId: 'live-ctx-1',
      prompt: 'why does step 2 use mutex?',
      liveContext: 'streaming token output: locking around shared buffer',
    });
    await tick();
    assert.equal(h.starts.length, 1, 'live context create should start activation');
    const deliveredPrompt = h.starts[0].prompt[0].text;
    assert.equal(deliveredPrompt.includes('old settled user turn'), false, 'settled turns before turn/end must not be duplicated');
    assert.equal(deliveredPrompt.includes('current generating question'), true, 'unsettled user message after turn/end should be included');
    assert.equal(deliveredPrompt.includes('streaming token output: locking around shared buffer'), true, 'client liveContext should be included');
    assert.equal(deliveredPrompt.includes('why does step 2 use mutex?'), true, 'user side question should be preserved');
    h.gates[0].ready();
    assert.equal((await pending).status, 200, 'live context create should return 200');
    assert.equal(
      (await post('create', { requestId: 'live-ctx-1', prompt: 'why does step 2 use mutex?', liveContext: 'different live' })).status,
      409,
      'changing liveContext on same requestId should return 409 conflict',
    );
  } finally { await h.cleanup(); }
});

// 测试目的：验证 /models 目录查询、隔离提供商失败、以及 /select-model 在线与冷恢复自动应用模型。
// 测试方法：配置含两家提供商（其中一家抛错）和 reasoning efforts 的 mock llm，调用 /models、/select-model、重载插件并触发 agent/created。
// 预期结果：/models 正确返回模型与思考档位并隔离异常提供商；/select-model 同步更新在线子代理并落盘；重载冷恢复触发 agent/created 时自动调用 model.select。
test('models discovery, select-model persistence, and cold-resume agent/created model override work end-to-end', async () => {
  const liveSelections = [];
  const coldSelections = [];
  const llm = {
    listProviders: () => [
      { id: 'xingchi', name: 'Xingchi' },
      { id: 'broken', name: 'Broken' },
    ],
    listModels: async (prov) => {
      if (prov === 'broken') throw new Error('upstream offline');
      if (prov === 'xingchi') {
        return [
          { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol' },
          { id: 'glm-vision', name: 'GLM Vision' },
        ];
      }
      return [];
    },
    resolveModelInfo: async (_prov, modelId) => ({
      inputModalities: modelId === 'glm-vision' ? ['text', 'image'] : ['text'],
      reasoning: {
        defaultEffort: 'medium',
        efforts: [
          { id: 'low', name: 'Low' },
          { id: 'medium', name: 'Medium' },
          { id: 'high', name: 'High' },
        ],
      },
    }),
    resolveCallConfig: async (sel) => {
      if (sel.model === 'bad-config') throw new Error('missing key');
    },
  };
  const h = harness({
    liveAgents: [
      ['parent', { session: { id: 'parent' }, model: { current: () => ({ provider: 'xingchi', model: 'gpt-6.1-sol', reasoningEffort: 'low' }) } }],
      ['child-1', { session: { id: 'child-1' }, model: { select: s => liveSelections.push(s) } }],
    ],
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: 'xingchi', model: 'gpt-6.1-sol' }) },
  });
  const post = requester(h.routes);
  try {
    h.apply();
    const catRes = await post('models', {});
    assert.equal(catRes.status, 200, 'models route should return 200');
    assert.equal(catRes.body.groups.length, 1, 'only healthy provider should appear in groups');
    assert.equal(catRes.body.failures.length, 1, 'failed provider should be isolated in failures');
    assert.equal(catRes.body.groups[0].models[0].reasoning.efforts.length, 3, 'model reasoning efforts should be included');
    assert.equal(catRes.body.groups[0].models[0].supportsImage, false, 'text-only model should report supportsImage:false');
    assert.equal(catRes.body.groups[0].models[1].supportsImage, true, 'vision model should report supportsImage:true');
    assert.deepEqual(catRes.body.current, { provider: 'xingchi', model: 'gpt-6.1-sol', reasoningEffort: 'low' }, 'current should inherit live parent model');

    const badSelect = await post('select-model', { childId: 'child-1', provider: 'xingchi', model: 'non-existent' });
    assert.equal(badSelect.status, 400, 'unknown model selection should be rejected with 400');

    const okSelect = await post('select-model', { childId: 'child-1', provider: 'xingchi', model: 'gpt-6.1-sol', reasoningEffort: 'high' });
    assert.equal(okSelect.status, 200, 'valid select-model should succeed with 200');
    assert.deepEqual(liveSelections, [{ provider: 'xingchi', model: 'gpt-6.1-sol', reasoningEffort: 'high' }], 'live child agent.model.select should be called immediately');

    // 重载插件并查询子会话模型与模拟冷恢复
    await h.close();
    h.apply();
    const childCat = await post('models', { childId: 'child-1' });
    assert.deepEqual(childCat.body.current, { provider: 'xingchi', model: 'gpt-6.1-sol', reasoningEffort: 'high' }, 'persisted child model override should survive plugin reload');

    h.emit('agent/created', {
      agent: { id: 'child-1', model: { select: s => coldSelections.push(s) } },
    });
    assert.deepEqual(coldSelections, [{ provider: 'xingchi', model: 'gpt-6.1-sol', reasoningEffort: 'high' }], 'cold-resumed child should automatically receive saved model override on agent/created');
  } finally { await h.cleanup(); }
});

// 测试目的：验证 /create 携带 modelSelection 与 images 时能通过附件接纳并透传 agentOptions。
// 测试方法：构造带 modelSelection、合法 PNG 图片及 mock attachments 服务的环境发起创建请求，并验证非法图片载荷被 400 拦截。
// 预期结果：合法请求将 agentOptions 与接纳后的图文块传给 startActivation；非法模型或图片返回 400。
test('create passes modelSelection as agentOptions and admits image attachments', async () => {
  const admittedBatches = [];
  const llm = {
    listProviders: () => [{ id: 'xingchi', name: 'Xingchi' }],
    listModels: async () => [{ id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol' }],
  };
  const attachments = {
    admitPromptContent: async (blocks) => {
      admittedBatches.push(blocks);
      return blocks.map(b => (b.type === 'image' ? { type: 'image', mediaType: b.mediaType, ref: 'mock-ref' } : b));
    },
  };
  const h = harness({ llm, attachments });
  const post = requester(h.routes);
  try {
    h.apply();
    assert.equal((await post('create', { prompt: 'x', images: [{ mediaType: 'image/bmp', data: 'abc' }] })).status, 400, 'unsupported image mediaType should return 400');
    assert.equal((await post('create', { prompt: 'x', modelSelection: { provider: 'xingchi', model: '' } })).status, 400, 'empty model id should return 400');

    const creating = post('create', {
      prompt: 'Inspect screenshot',
      modelSelection: { provider: 'xingchi', model: 'gpt-6.1-sol', reasoningEffort: 'high' },
      images: [{ mediaType: 'image/png', data: 'iVBORw0KGgo=' }],
    });
    await tick();
    assert.equal(h.starts.length, 1, 'valid model + image create should start activation');
    assert.deepEqual(h.starts[0].agentOptions, { provider: 'xingchi', model: 'gpt-6.1-sol', reasoningEffort: 'high' }, 'agentOptions should forward modelSelection');
    assert.equal(admittedBatches.length, 1, 'attachments.admitPromptContent should be invoked once');
    assert.equal(h.starts[0].prompt[0].ref, 'mock-ref', 'admitted image block should reach startActivation');
    h.gates[0].ready();
    const res = await creating;
    assert.equal(res.status, 200, 'create with modelSelection and images should return 200');
  } finally { await h.cleanup(); }
});

// 测试目的：验证纯文本模型附带图片或并发子代理达上限时返回结构化错误码与准确 HTTP 状态码。
// 测试方法：先用声明 inputModalities:['text'] 的模型提交图片验证预检 400，再模拟 startActivation 抛出 MODEL_DOES_NOT_SUPPORT_IMAGES 与 ACTIVATION_LIMIT_REACHED。
// 预期结果：不支持图片返回 400 + code:'MODEL_DOES_NOT_SUPPORT_IMAGES'；并发上限返回 429 + code:'ACTIVATION_LIMIT_REACHED'。
test('image-unsupported models and subagent activation limits return structured error codes', async () => {
  const llm = {
    listProviders: () => [{ id: 'xingchi', name: 'Xingchi' }],
    listModels: async () => [{ id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol' }],
    resolveModelInfo: async () => ({ inputModalities: ['text'] }),
  };
  const h = harness({ llm });
  const post = requester(h.routes);
  try {
    h.apply();
    // 场景 1：宿主前置能力预检直接拦截不支持图片的模型
    const prechecked = await post('create', {
      prompt: 'Inspect screenshot',
      modelSelection: { provider: 'xingchi', model: 'gpt-6.1-sol' },
      images: [{ mediaType: 'image/png', data: 'iVBORw0KGgo=' }],
    });
    assert.equal(prechecked.status, 400, 'precheck for text-only model with image should return 400');
    assert.equal(prechecked.body.code, 'MODEL_DOES_NOT_SUPPORT_IMAGES', 'precheck should return structured MODEL_DOES_NOT_SUPPORT_IMAGES code');
    assert.equal(h.starts.length, 0, 'precheck failure must not invoke startActivation');

    // 场景 2：startActivation 自身抛出特定业务错误码时的兜底映射
    let throwCode = 'MODEL_DOES_NOT_SUPPORT_IMAGES';
    h.ctx.subagents.startActivation = () => Promise.reject(Object.assign(new Error('subagent refused'), { code: throwCode }));
    const fromManagerImg = await post('create', { prompt: 'hello' });
    assert.equal(fromManagerImg.status, 400, 'startActivation MODEL_DOES_NOT_SUPPORT_IMAGES should map to 400');
    assert.equal(fromManagerImg.body.code, 'MODEL_DOES_NOT_SUPPORT_IMAGES', 'response should preserve MODEL_DOES_NOT_SUPPORT_IMAGES code');

    throwCode = 'ACTIVATION_LIMIT_REACHED';
    const fromLimit = await post('create', { prompt: 'hello' });
    assert.equal(fromLimit.status, 429, 'startActivation ACTIVATION_LIMIT_REACHED should map to 429');
    assert.equal(fromLimit.body.code, 'ACTIVATION_LIMIT_REACHED', 'response should preserve ACTIVATION_LIMIT_REACHED code');
  } finally { await h.cleanup(); }
});

// 测试目的：验证非法 requestId、非字符串 label 及非字符串 liveContext 会在启动前被 400 拦截。
// 测试方法：分别传入含非法字符的 requestId、数字类型的 label 与对象类型的 liveContext。
// 预期结果：所有非法参数均返回 400 且不触发 startActivation。
test('invalid requestId, label, and liveContext are rejected before startup', async () => {
  const h = harness();
  const post = requester(h.routes);
  try {
    h.apply();
    assert.equal((await post('create', { prompt: 'x', requestId: 'not allowed!' })).status, 400, 'invalid requestId should return 400');
    assert.equal((await post('create', { prompt: 'x', label: 3 })).status, 400, 'non-string label should return 400');
    assert.equal((await post('create', { prompt: 'x', liveContext: { bad: true } })).status, 400, 'non-string liveContext should return 400');
    assert.equal(h.starts.length, 0, 'invalid payloads must not start any activation');
  } finally { await h.cleanup(); }
});
