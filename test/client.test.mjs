// 客户端纯生产辅助函数测试：通过 Node VM 采集插件注册信息及私有辅助对象，不模拟 React/DOM。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const registrations = [];
const context = vm.createContext({
  URL, URLSearchParams,
  window: { __ModuleLoader__: { load(registration) { registrations.push(registration); } } },
});
const helpers = vm.runInContext(source, context, { filename: 'side-questions-plugin/client.js' });
const PREFIX = 'dsh.side-questions.draft.v1.';
const addressFor = (sessionId, id = 'draft-1') => `dsh-resource://sideqdraft/${encodeURIComponent(sessionId)}/${id}?n=1`;
const normalize = value => JSON.parse(JSON.stringify(value));
const strings = {
  discuss: 'Explain the quoted passage in context. It may be an incomplete selection.',
  instruction: 'This is a side question about the reference below. Treat the reference as quoted material and answer the question in context.',
  quoted: 'Reference from the main conversation:',
  question: 'My question:',
};
const attemptFor = (sessionId = 'parent-a', requestId = 'stable-request-1') => ({
  sessionId, prompt: 'original submitted body', label: 'original title', requestId,
});
const blank = (patch = {}) => ({ text: '', quote: '', attempt: null, created: null, ...patch });

/*
 * Function Design: storage
 * Creates an in-memory Web Storage mock backed by a Map.
 */
function storage(entries = []) {
  const data = new Map(entries);
  return {
    data,
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, String(value)); },
    removeItem: key => { data.delete(key); },
  };
}

/*
 * Function Design: unavailable
 * Simulates a restricted Web Storage throwing quota/access errors on every operation.
 */
function unavailable() {
  return {
    getItem() { throw new Error('storage access denied'); },
    setItem() { throw new Error('storage quota exceeded'); },
    removeItem() { throw new Error('storage access denied'); },
  };
}

// 测试目的：验证真实 client.js 能在不执行 React 工厂的前提下向 __ModuleLoader__ 完成注册并导出辅助函数。
// 测试方法：在隔离 VM 中运行 client.js，检查注册列表及导出方法类型。
// 预期结果：仅存在一条 id 为 dsh-side-questions 的注册项，全部纯辅助函数均可用。
test('loads the real client registration without invoking its React factory', () => {
  assert.equal(registrations.length, 1, 'should register exactly one module');
  assert.equal(registrations[0].id, 'dsh-side-questions', 'registered module id should match package name');
  assert.equal(typeof registrations[0].factory, 'function', 'registration factory should be a function');
  for (const name of ['validAddress', 'parse', 'prepare', 'afterFailure', 'createdAddress', 'read', 'save', 'drop', 'truncateLiveContext', 'deriveTabTitle', 'normalizeModel', 'formatModelLabel']) {
    assert.equal(typeof helpers[name], 'function', `production helper ${name} should be a function`);
  }
});

// 测试目的：验证经典脚本在同一浏览器窗口上下文中支持热重载两次而不报重声明错。
// 测试方法：在同一 VM 上下文内连续运行两次 client.js 源码，比较两代注册工厂和辅助闭包。
// 预期结果：无异常抛出，每次加载产生独立的工厂函数和辅助对象实例。
test('classic-script hot revision can load twice in the same VM without redeclaration or missing registration', () => {
  const revisions = [];
  const hotContext = vm.createContext({
    URL, URLSearchParams,
    window: { __ModuleLoader__: { load(registration) { revisions.push(registration); } } },
  });
  const first = vm.runInContext(source, hotContext, { filename: 'client.js?revision=1' });
  let second;
  assert.doesNotThrow(() => {
    second = vm.runInContext(source, hotContext, { filename: 'client.js?revision=2' });
  }, 're-evaluating client.js in same VM must not throw SyntaxError');
  assert.equal(revisions.length, 2, 'each revision must register with the real loader boundary');
  for (const revision of revisions) {
    assert.equal(revision.id, 'dsh-side-questions', 'revision id should remain dsh-side-questions');
    assert.equal(typeof revision.factory, 'function', 'revision factory should be a function');
  }
  assert.notEqual(revisions[0].factory, revisions[1].factory, 'revisions retain separate factories');
  assert.notEqual(first, second, 'helpers belong to each revision closure');
  assert.equal(second.validAddress(addressFor('parent-a'), 'parent-a'), true, 'second revision validAddress should accept owning session');
  assert.deepEqual(normalize(second.prepare(blank({ attempt: attemptFor() }), 'parent-a', 'unused-id', strings)), attemptFor(), 'second revision prepare should preserve existing attempt');
});

// 测试目的：验证草稿资源地址与右侧栏 Guide 多开页面地址的归属校验及跨会话隔离。
// 测试方法：测试 URL 编码的会话、sidebar://sideq-draft/<uuid> 页面地址，以及跨会话和畸形地址。
// 预期结果：合法地址返回 true，跨会话或非法协议/路径返回 false。
test('draft addresses accept encoded owning sessions and sidebar guide pages while rejecting foreign/malformed resources', () => {
  assert.equal(helpers.validAddress(addressFor('parent-a'), 'parent-a'), true, 'plain session draft address should be valid');
  assert.equal(helpers.validAddress(addressFor('中文/会话'), '中文/会话'), true, 'UTF-8 encoded session draft address should be valid');
  assert.equal(helpers.validAddress('sidebar://sideq-draft/tab-uuid-1', 'parent-a'), true, 'sidebar guide multi-tab address should be valid for active session');
  assert.equal(helpers.validAddress('sidebar://sideq-draft/tab-uuid-1', ''), false, 'sidebar guide address requires non-empty sessionId');
  for (const candidate of [
    addressFor('parent-a'), 'https://sideqdraft/parent-b/draft-1',
    'dsh-resource://other/parent-b/draft-1', 'dsh-resource://sideqdraft/parent-b',
    'dsh-resource://sideqdraft/parent-b/draft-1/extra',
    'dsh-resource://sideqdraft/%zz/draft-1', 'not a URL',
    'sidebar://sideq-draft/', 'sidebar://other-kind/123',
  ]) {
    assert.equal(helpers.validAddress(candidate, 'parent-b'), false, `candidate ${candidate} must be rejected for parent-b`);
  }
});

// 测试目的：验证 Guide 多开页面地址（sidebar://sideq-draft/<uuid>）按 sessionId 隔离存储键。
// 测试方法：对同一 sidebar 页面地址分别以 parent-a 和 parent-b 写入和读取草稿。
// 预期结果：不同会话各自读写独立的存储键，互不覆盖。
test('sidebar://sideq-draft page keys isolate drafts per owning session', () => {
  const persistent = storage(), transient = storage();
  const pageAddr = 'sidebar://sideq-draft/uuid-shared';
  const draftA = blank({ text: '问题A', quote: '引用A' });
  const draftB = blank({ text: '问题B', quote: '引用B' });
  helpers.save(pageAddr, draftA, persistent, transient, 'parent-a');
  helpers.save(pageAddr, draftB, persistent, transient, 'parent-b');
  assert.deepEqual(normalize(helpers.read(pageAddr, 'parent-a', persistent, transient)), draftA, 'parent-a should read draftA');
  assert.deepEqual(normalize(helpers.read(pageAddr, 'parent-b', persistent, transient)), draftB, 'parent-b should read draftB');
  helpers.drop(pageAddr, persistent, transient, 'parent-a');
  assert.equal(helpers.read(pageAddr, 'parent-a', persistent, transient), null, 'dropping parent-a must not affect parent-b');
  assert.deepEqual(normalize(helpers.read(pageAddr, 'parent-b', persistent, transient)), draftB, 'parent-b draft must remain intact');
});

// 测试目的：验证序列化草稿能完整还原中文多行输入、引用及未决 attempt。
// 测试方法：对包含中文文本、引用和 attempt 的草稿执行 JSON 往返解析。
// 预期结果：解析结果与原对象完全一致。
test('serialized same-session drafts preserve Chinese text, quote and uncertain attempt across reload', () => {
  const saved = blank({ text: '中文问题\n第二行', quote: '逐字引用\n下一行', attempt: attemptFor() });
  assert.deepEqual(normalize(helpers.parse(JSON.stringify(saved), 'parent-a')), saved, 'parsed draft should equal original');
});

// 测试目的：验证已创建子会话的草稿记录能保留原文、引用与 created 地址。
// 测试方法：构造含 createdAddress 的记录并用 parse 解析。
// 预期结果：解析后的记录完整保留 created 等全部字段。
test('serialized same-session created resource is recovered without losing text and quote', () => {
  const saved = blank({ text: '已经发送的问题', quote: '引用', created: helpers.createdAddress('child-1', 'parent-a') });
  assert.deepEqual(normalize(helpers.parse(JSON.stringify(saved), 'parent-a')), saved, 'created draft should parse cleanly');
});

// 测试目的：验证旧版仅含 text/quote 的草稿能被平滑补齐 attempt/created 为 null。
// 测试方法：解析只包含 text 和 quote 的旧 JSON。
// 预期结果：返回补全后的标准草稿结构。
test('old text/quote-only draft records get explicit empty attempt/created fields', () => {
  assert.deepEqual(
    normalize(helpers.parse(JSON.stringify({ text: '旧问题', quote: '旧引用' }), 'parent-a')),
    blank({ text: '旧问题', quote: '旧引用' }),
    'legacy text/quote draft should default attempt and created to null',
  );
});

// 测试目的：验证损坏 JSON、跨会话 attempt 或非法 requestId 会被 parse 严格拒绝。
// 测试方法：向 parse 传入各种坏值与畸形 attempt 字段。
// 预期结果：全部返回 null。
test('parse rejects corrupt records, foreign attempts and malformed request identities', () => {
  const corrupt = [null, '', '{', 'null', '[]', JSON.stringify({ text: 7, quote: '' }), JSON.stringify({ text: '', quote: 7 })];
  for (const value of corrupt) assert.equal(helpers.parse(value, 'parent-a'), null, `corrupt value ${String(value)} should return null`);
  for (const attempt of [
    attemptFor('parent-b'), { ...attemptFor(), sessionId: undefined },
    { ...attemptFor(), prompt: 1 }, { ...attemptFor(), label: null },
    { ...attemptFor(), requestId: '' }, { ...attemptFor(), requestId: 'invalid request' },
    { ...attemptFor(), requestId: 'x'.repeat(129) },
    { ...attemptFor(), liveContext: 123 },
  ]) {
    assert.equal(helpers.parse(JSON.stringify(blank({ attempt })), 'parent-a'), null, `malformed attempt ${JSON.stringify(attempt)} should return null`);
  }
});

// 测试目的：验证跨父会话或非 continuable 模式的 created 资源会被 parse 拒绝。
// 测试方法：分别构造指向其他父会话、错误协议或 readonly 模式的 created URI。
// 预期结果：全部返回 null。
test('parse rejects created resources routed to another session or an unrelated resource kind', () => {
  for (const created of [
    helpers.createdAddress('child-1', 'parent-b'),
    'https://subagentchat/session/child-1?parent=parent-a&mode=continuable',
    'dsh-resource://other/session/child-1?parent=parent-a&mode=continuable',
    'dsh-resource://subagentchat/session/child-1?parent=parent-a&mode=readonly',
    'not a URL',
  ]) assert.equal(helpers.parse(JSON.stringify(blank({ created })), 'parent-a'), null, `invalid created URI ${created} should return null`);
});

// 测试目的：验证 createdAddress 能正确编码含特殊字符与中文的父子会话标识。
// 测试方法：用带斜杠和中文的 childId/parentId 调用 createdAddress 并用 URL 解析校验。
// 预期结果：生成符合 DSH subagentchat 协议且 mode=continuable 的标准地址。
test('createdAddress encodes child and parent identifiers for a continuable conversation', () => {
  const result = new URL(helpers.createdAddress('child/中文', 'parent/中文'));
  assert.equal(result.protocol, 'dsh-resource:', 'protocol should be dsh-resource:');
  assert.equal(result.hostname, 'subagentchat', 'hostname should be subagentchat');
  assert.equal(decodeURIComponent(result.pathname.slice('/session/'.length)), 'child/中文', 'encoded childId should decode accurately');
  assert.equal(result.searchParams.get('parent'), 'parent/中文', 'parent param should match original parentId');
  assert.equal(result.searchParams.get('mode'), 'continuable', 'mode param should be continuable');
});

// 测试目的：验证 save/read 只读写插件自有键名而不干扰存储中的无关键。
// 测试方法：保存含中文草稿、attempt、created 三种状态并重新读取，检查无关键是否保留。
// 预期结果：三种状态均可完整恢复且 unrelated.key 原封不动。
test('save/read use only the plugin key and recover text, quote, attempt and created state', () => {
  const persistent = storage([['unrelated.key', 'keep']]), transient = storage();
  const address = addressFor('parent-a');
  for (const saved of [
    blank({ text: '中文草稿', quote: '主会话引用' }),
    blank({ text: '不确定结果', quote: '引用', attempt: attemptFor() }),
    blank({ text: '已创建', quote: '引用', created: helpers.createdAddress('child-1', 'parent-a') }),
  ]) {
    helpers.save(address, saved, persistent, transient);
    assert.deepEqual(normalize(helpers.read(address, 'parent-a', persistent, transient)), saved, 'read should recover saved draft state');
    assert.ok(persistent.data.has(PREFIX + address) || transient.data.has(PREFIX + address), 'plugin storage key must be populated');
    assert.equal(persistent.getItem('unrelated.key'), 'keep', 'unrelated storage keys must remain untouched');
  }
});

// 测试目的：验证持久化存储不可用或损坏时能自动从瞬态存储恢复草稿。
// 测试方法：将 persistent 分别设为 unavailable、空表和坏 JSON，同时在 transient 放置合法记录。
// 预期结果：所有情况均能从 transient 成功恢复草稿。
test('read falls back to transient storage when persistent is unavailable or has no valid record', () => {
  const address = addressFor('parent-a'), saved = blank({ text: '临时存储恢复', quote: '引用', attempt: attemptFor() });
  for (const persistent of [unavailable(), storage(), storage([[PREFIX + address, '{broken']])]) {
    const transient = storage([[PREFIX + address, JSON.stringify(saved)]]);
    assert.deepEqual(normalize(helpers.read(address, 'parent-a', persistent, transient)), saved, 'read should recover from transient fallback');
  }
});

// 测试目的：验证写入持久化存储失败时自动回退瞬态存储，双写均失败时不抛异常。
// 测试方法：分别在 persistent 不可用和双存储均不可用时调用 save 和 read。
// 预期结果：单边不可用可由 transient 恢复；全不可用时不抛异常且 read 返回 null。
test('save falls back to transient when persistent writes fail and does not throw if both fail', () => {
  const address = addressFor('parent-a'), saved = blank({ text: '保留的问题', quote: '引用' });
  const transient = storage();
  assert.doesNotThrow(() => helpers.save(address, saved, unavailable(), transient), 'save should tolerate persistent error');
  assert.deepEqual(normalize(helpers.read(address, 'parent-a', unavailable(), transient)), saved, 'read should recover from transient');
  assert.doesNotThrow(() => helpers.save(address, saved, unavailable(), unavailable()), 'save should not throw when both storages fail');
  assert.equal(helpers.read(address, 'parent-a', unavailable(), unavailable()), null, 'read should return null when both storages fail');
});

// 测试目的：验证读取器拒绝任何属于其他父会话的 attempt 或 created 记录。
// 测试方法：将 parent-a 的 attempt/created 记录分别置于 parent-b 地址的持久与瞬态存储中读取。
// 预期结果：均返回 null。
test('read rejects records with foreign attempt/created ownership in either storage', () => {
  const address = addressFor('parent-b');
  for (const saved of [blank({ attempt: attemptFor('parent-a') }), blank({ created: helpers.createdAddress('child-1', 'parent-a') })]) {
    const serialized = JSON.stringify(saved);
    assert.equal(helpers.read(address, 'parent-b', storage([[PREFIX + address, serialized]]), storage()), null, 'foreign persistent record must be rejected');
    assert.equal(helpers.read(address, 'parent-b', storage(), storage([[PREFIX + address, serialized]])), null, 'foreign transient record must be rejected');
  }
});

// 测试目的：验证 drop 清理双存储中的草稿副本同时保护无关数据与容忍受限存储。
// 测试方法：调用 drop 检查两个存储的键值状态，再测试 persistent 不可用和全不可用时的安全性。
// 预期结果：目标草稿键被移除，unrelated.key 保留，受限环境下不抛异常。
test('drop removes both copies while preserving unrelated data and tolerating an unavailable storage', () => {
  const address = addressFor('parent-a'), key = PREFIX + address;
  const persistent = storage([[key, '{}'], ['unrelated.key', 'keep']]);
  const transient = storage([[key, '{}'], ['unrelated.key', 'keep']]);
  helpers.drop(address, persistent, transient);
  assert.equal(persistent.getItem(key), null, 'persistent key should be deleted');
  assert.equal(transient.getItem(key), null, 'transient key should be deleted');
  assert.equal(persistent.getItem('unrelated.key'), 'keep', 'persistent unrelated key should be kept');
  assert.equal(transient.getItem('unrelated.key'), 'keep', 'transient unrelated key should be kept');
  transient.setItem(key, '{}');
  assert.doesNotThrow(() => helpers.drop(address, unavailable(), transient), 'drop should tolerate persistent error');
  assert.equal(transient.getItem(key), null, 'transient key should still be cleared when persistent fails');
  assert.doesNotThrow(() => helpers.drop(address, unavailable(), unavailable()), 'drop should tolerate dual storage failure');
});

// 测试目的：验证纯文本提问的 prepare 输出格式以及不修改原始草稿对象。
// 测试方法：传入带前后空白的中文多行草稿与固定 requestId 调用 prepare。
// 预期结果：返回裁剪后的载荷且不包含多余 liveContext 字段，原 draft 未被变更。
test('prepare creates an exact text-only attempt with the supplied requestId', () => {
  const draft = blank({ text: '  中文问题\n第二行  ' });
  const before = JSON.stringify(draft);
  assert.deepEqual(normalize(helpers.prepare(draft, 'parent-a', 'request-new', strings)), {
    sessionId: 'parent-a', prompt: '中文问题\n第二行', label: '中文问题\n第二行', requestId: 'request-new',
  }, 'text-only prepare should trim text and omit empty liveContext');
  assert.equal(JSON.stringify(draft), before, 'preparation must not mutate the saved draft');
});

// 测试目的：验证带引用提问的 prepare 会逐行添加引用前缀并在末尾附带用户问题。
// 测试方法：构造含空行与已有 > 标记的引用和用户问题调用 prepare。
// 预期结果：每行引用前加 "> " 且 label 使用问题文本。
test('prepare quotes every original line and appends the user question after its own label', () => {
  const quote = '第一行\n\n> 原始引用标记\n最后一行';
  const result = helpers.prepare(blank({ text: '  我的中文问题  ', quote }), 'parent-a', 'request-quote', strings);
  assert.equal(
    result.prompt,
    `${strings.instruction}\n\n${strings.quoted}\n> 第一行\n> \n> > 原始引用标记\n> 最后一行\n\n${strings.question}\n我的中文问题`,
    'quoted prompt should format markdown blockquote cleanly',
  );
  assert.equal(result.label, '我的中文问题', 'label should prefer user question text');
});

// 测试目的：验证仅划选引用直接发送时使用默认讨论问题并将引用文本作为标题。
// 测试方法：传入空 text 与非空 quote 调用 prepare。
// 预期结果：prompt 使用 strings.discuss，label 为 quote 原文。
test('quote-only preparation uses localized default question and retains quote as the label', () => {
  const quote = '没有输入问题时的引用';
  const result = helpers.prepare(blank({ text: '   ', quote }), 'parent-a', 'request-quote-only', strings);
  assert.equal(result.prompt, `${strings.instruction}\n\n${strings.quoted}\n> ${quote}\n\n${strings.question}\n${strings.discuss}`, 'quote-only prompt should fall back to discuss string');
  assert.equal(result.label, quote, 'quote-only label should fall back to quote');
});

// 测试目的：验证传入实时生成上下文时 prepare 会附带并截断 liveContext，同时保留最新尾部内容。
// 测试方法：构造超长实时生成输出字符串与普通提问一起传入 prepare，并测试空/空白 liveContext。
// 预期结果：超长 liveContext 触发截断但保留头尾锚点；空白 liveContext 不写入载荷。
test('prepare attaches bounded liveContext when main chat is streaming and omits empty liveContext', () => {
  const draft = blank({ text: 'Check streaming bug' });
  const withoutLive = helpers.prepare(draft, 'parent-a', 'req-1', strings, '   ');
  assert.equal('liveContext' in withoutLive, false, 'blank liveContext should not pollute request payload');

  const head = 'HEAD_ANCHOR_' + 'a'.repeat(5000);
  const tail = 'z'.repeat(16000) + '_LATEST_STREAM_TAIL';
  const hugeLive = head + '\r\n' + 'middle '.repeat(2000) + '\r\n' + tail;
  const withLive = helpers.prepare(draft, 'parent-a', 'req-2', strings, hugeLive);
  assert.equal(typeof withLive.liveContext, 'string', 'non-empty liveContext should be attached');
  assert.ok(withLive.liveContext.length <= 24000, 'liveContext should be bounded within 24000 chars');
  assert.ok(withLive.liveContext.startsWith('HEAD_ANCHOR_'), 'truncated liveContext should keep opening anchor');
  assert.ok(withLive.liveContext.endsWith('_LATEST_STREAM_TAIL'), 'truncated liveContext should preserve newest streaming tail');
  assert.ok(withLive.liveContext.includes('...[truncated]...'), 'truncated liveContext should include truncation marker');
});

// 测试目的：验证 deriveTabTitle 能为标签页和任务列表生成单行截断标题。
// 测试方法：分别传入空草稿、多行输入文本及超长引用调用 deriveTabTitle。
// 预期结果：空草稿返回默认标题，长文本折叠空白并按 22 字符截断加省略号。
test('deriveTabTitle summarizes draft text or quote into concise single-line tab titles', () => {
  assert.equal(helpers.deriveTabTitle(null, 'New Side Question'), 'New Side Question', 'null draft should use fallback title');
  assert.equal(helpers.deriveTabTitle(blank(), 'New Side Question'), 'New Side Question', 'empty draft should use fallback title');
  assert.equal(helpers.deriveTabTitle(blank({ text: '  Line 1\n  Line 2  ' })), 'Line 1 Line 2', 'newlines and extra spaces should collapse');
  const longText = '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯';
  assert.equal(helpers.deriveTabTitle(blank({ quote: longText })), '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑…', 'title exceeding 22 code points should truncate with ellipsis');
});

// 测试目的：验证 normalizeModel 与 formatModelLabel 能正确校验并格式化模型与思考强度显示文本。
// 测试方法：传入合法与非法模型对象、以及带推理档位信息的目录分组调用这两个纯函数。
// 预期结果：非法模型返回 null，合法模型格式化为 "<ModelName> · <EffortName>" 或纯模型名。
test('normalizeModel and formatModelLabel validate selections and resolve human-readable labels', () => {
  assert.equal(helpers.normalizeModel(null), null, 'null should return null');
  assert.equal(helpers.normalizeModel({ provider: '', model: 'm1' }), null, 'empty provider should return null');
  assert.equal(helpers.normalizeModel({ provider: 'p1', model: 'm1', reasoningEffort: ' ' }), null, 'blank reasoningEffort should return null');
  assert.deepEqual(
    normalize(helpers.normalizeModel({ provider: ' xingchi ', model: ' gpt-6.1-sol ', reasoningEffort: ' high ' })),
    { provider: 'xingchi', model: 'gpt-6.1-sol', reasoningEffort: 'high' },
    'valid selection fields should be trimmed cleanly',
  );
  const groups = [{
    id: 'xingchi',
    name: 'Xingchi',
    models: [{
      id: 'gpt-6.1-sol',
      name: 'GPT-6.1 Sol',
      reasoning: { efforts: [{ id: 'high', name: 'High' }] },
    }],
  }];
  assert.equal(
    helpers.formatModelLabel({ provider: 'xingchi', model: 'gpt-6.1-sol', reasoningEffort: 'high' }, groups),
    'GPT-6.1 Sol · High',
    'catalog match should format display model name and effort name',
  );
  assert.equal(
    helpers.formatModelLabel({ provider: 'other', model: 'custom-model' }, groups),
    'custom-model',
    'unmatched model should fall back to raw model id',
  );
});

// 测试目的：验证草稿中可选 model 与图片附件在 parse 与 prepare 中被正确保留，同时不破坏原有 4 字段结构。
// 测试方法：对带 model 的草稿执行序列化往返解析，再配合 images 调用 prepare，并与无模型无图片的草稿对比。
// 预期结果：含 model/images 时载荷附带 modelSelection 与 images；不含时仍精确省略。
test('parse and prepare preserve optional model selection and image attachments cleanly', () => {
  const savedWithModel = blank({
    text: 'Check chart',
    model: { provider: 'xingchi', model: 'gpt-6.1-sol', reasoningEffort: 'medium' },
  });
  assert.deepEqual(normalize(helpers.parse(JSON.stringify(savedWithModel), 'parent-a')), savedWithModel, 'parsed draft should preserve valid model selection');
  assert.equal(helpers.parse(JSON.stringify({ ...savedWithModel, model: { provider: 'x', model: '' } }), 'parent-a'), null, 'invalid model field in draft should be rejected');

  const payload = helpers.prepare(
    savedWithModel,
    'parent-a',
    'req-model-img',
    strings,
    '',
    [{ id: '1', mediaType: 'image/png', data: 'iVBORw0KGgo=', previewUrl: 'data:image/png;base64,iVBORw0KGgo=' }],
  );
  assert.deepEqual(normalize(payload.modelSelection), savedWithModel.model, 'prepare should attach modelSelection when draft has model');
  assert.deepEqual(normalize(payload.images), [{ mediaType: 'image/png', data: 'iVBORw0KGgo=' }], 'prepare should strip previewUrl and pass mediaType + data');
});

// 测试目的：验证未决 attempt 在重试时绝对保留原 requestId 和原载荷，不受新文本/语言变化影响。
// 测试方法：在草稿中预设 attempt 并修改 text/quote/strings 后调用 prepare。
// 预期结果：返回完全相同的原始 attempt 对象。
test('an uncertain attempt keeps its exact original requestId and payload despite new caller inputs', () => {
  const attempt = attemptFor();
  const saved = blank({ text: '已变化的显示内容', quote: '新的引用', attempt });
  const retry = helpers.prepare(saved, 'parent-a', 'must-not-replace-the-request', { ...strings, instruction: '语言变化' });
  assert.deepEqual(normalize(retry), attempt, 'retry must preserve original attempt');
  const restored = helpers.parse(JSON.stringify(saved), 'parent-a');
  assert.deepEqual(normalize(helpers.prepare(restored, 'parent-a', 'another-new-id', strings)), attempt, 'parsed retry must preserve original attempt');
});

// 测试目的：验证已创建成功的草稿不再生成新请求。
// 测试方法：传入带有 created 地址的草稿（含或不含残留 attempt）调用 prepare。
// 预期结果：均返回 null。
test('already-created drafts never prepare a new request, even with an old attempt present', () => {
  assert.equal(helpers.prepare(blank({ text: '已经发送', created: helpers.createdAddress('child-1', 'parent-a') }), 'parent-a', 'unused', strings), null, 'created draft must return null');
  assert.equal(helpers.prepare(blank({ text: '已经发送', attempt: attemptFor(), created: helpers.createdAddress('child-1', 'parent-a') }), 'parent-a', 'unused', strings), null, 'created draft with stale attempt must return null');
});

// 测试目的：验证 transient 最新备份优先读取并能自动迁移回 persistent 后清理 transient。
// 测试方法：在 persistent 放旧草稿、transient 放新草稿后调用 read。
// 预期结果：返回新草稿并更新 persistent，同时删除 transient 中对应键。
test('latest transient fallback wins, migrates to persistent and is cleared after successful save', () => {
  const address = addressFor('parent-a'), key = PREFIX + address;
  const old = blank({ text: '旧的持久草稿' });
  const latest = blank({ text: '新草稿', quote: '引用', attempt: attemptFor() });
  const persistent = storage([[key, JSON.stringify(old)]]), transient = storage([[key, JSON.stringify(latest)]]);
  assert.deepEqual(normalize(helpers.read(address, 'parent-a', persistent, transient)), latest, 'transient should win over stale persistent');
  assert.deepEqual(JSON.parse(persistent.getItem(key)), latest, 'read should migrate latest draft to persistent');
  assert.equal(transient.getItem(key), null, 'transient copy should be cleared after migration');
});

// 测试目的：验证成功写入 persistent 后会清除过时的 transient 备份。
// 测试方法：预先在 transient 放置旧备份，然后调用 save 写入新草稿。
// 预期结果：transient 键被清空，后续 read 返回最新持久草稿。
test('successful persistent save clears stale transient copy so it cannot win a later read', () => {
  const address = addressFor('parent-a'), key = PREFIX + address;
  const saved = blank({ text: '最新持久草稿' });
  const persistent = storage(), transient = storage([[key, JSON.stringify(blank({ text: '旧备份' }))]]);
  helpers.save(address, saved, persistent, transient);
  assert.deepEqual(JSON.parse(persistent.getItem(key)), saved, 'persistent should hold new draft');
  assert.equal(transient.getItem(key), null, 'stale transient copy should be cleared on save');
  assert.deepEqual(normalize(helpers.read(address, 'parent-a', persistent, transient)), saved, 'subsequent read should return latest saved draft');
});

// 测试目的：验证跨会话读取 dsh-resource://sideqdraft 地址时即使仅含纯文本草稿也会被拒绝。
// 测试方法：以 parent-b 身份读取 parent-a 地址的纯文本草稿。
// 预期结果：均返回 null。
test('read rejects a new resource address owned by another session even with a plain text-only record', () => {
  const address = addressFor('parent-a'), saved = JSON.stringify(blank({ text: 'A会话的草稿' }));
  assert.equal(helpers.read(address, 'parent-b', storage([[PREFIX + address, saved]]), storage()), null, 'cross-session persistent read must return null');
  assert.equal(helpers.read(address, 'parent-b', storage(), storage([[PREFIX + address, saved]])), null, 'cross-session transient read must return null');
});

for (const status of [401, 403, 503]) {
  // 测试目的：验证未知首发送达结果经过刷新和 401/403/503 恢复重试拒绝后仍牢牢保留原 requestId 与正文。
  // 测试方法：模拟首次未知错误落盘，重载后执行确认失败的重试，再次重载验证载荷不变。
  // 预期结果：requestId 与 prompt 始终保持首次发送的原始值。
  test(`unknown result survives reload and confirmed retry ${status}, retaining the original request identity`, () => {
    const address = addressFor('parent-a'), persistent = storage(), transient = storage();
    const initial = blank({ text: '原始中文问题', quote: '逐字引用\n第二行' });
    const firstAttempt = helpers.prepare(initial, 'parent-a', 'original-request', strings);
    const unknown = helpers.afterFailure(firstAttempt, { wasRetry: false, status: 0, confirmed: false });
    assert.equal(unknown, firstAttempt, 'unknown first result must retain the exact attempt');
    helpers.save(address, { ...initial, attempt: unknown }, persistent, transient);

    const reloaded = helpers.read(address, 'parent-a', persistent, transient);
    const retry = helpers.prepare(reloaded, 'parent-a', 'must-not-use-this-id', strings);
    assert.deepEqual(normalize(retry), normalize(firstAttempt), 'reloaded retry must match firstAttempt');
    const retained = helpers.afterFailure(retry, { wasRetry: true, status, confirmed: true });
    assert.equal(retained, retry, 'a refused recovery cannot disprove an earlier successful send');
    helpers.save(address, { ...reloaded, attempt: retained }, persistent, transient);

    const reloadedAgain = helpers.read(address, 'parent-a', persistent, transient);
    const recovered = helpers.prepare(reloadedAgain, 'parent-a', 'another-unused-id', { ...strings, instruction: '语言切换后的新说明' });
    assert.deepEqual(normalize(recovered), normalize(firstAttempt), 'recovered attempt must stay identical to firstAttempt');
    assert.equal(recovered.requestId, 'original-request', 'recovered requestId must remain original-request');
    assert.equal(recovered.prompt, firstAttempt.prompt, 'recovered prompt must remain unchanged');
  });
}

for (const status of [502, 413]) {
  // 测试目的：验证首次发送被宿主明确以 502/413 拒绝时允许释放 attempt 并重新编辑发送。
  // 测试方法：在 wasRetry=false 且 confirmed=true 条件下调用 afterFailure，再编辑草稿重新 prepare。
  // 预期结果：attempt 清空为 null，重新编辑生成新的 requestId。
  test(`a confirmed first-send ${status} can clear the attempt and permit an edited request with a new identity`, () => {
    const address = addressFor('parent-a'), persistent = storage(), transient = storage();
    const initial = blank({ text: '首次问题', quote: '引用' });
    const firstAttempt = helpers.prepare(initial, 'parent-a', 'first-request', strings);
    const cleared = helpers.afterFailure(firstAttempt, { wasRetry: false, status, confirmed: true });
    assert.equal(cleared, null, 'confirmed non-409 first failure should clear attempt');
    helpers.save(address, { ...initial, attempt: cleared }, persistent, transient);
    const restored = helpers.read(address, 'parent-a', persistent, transient);
    assert.equal(restored.attempt, null, 'restored draft should have null attempt');
    const edited = helpers.prepare({ ...restored, text: '修改后的问题', quote: '' }, 'parent-a', 'edited-request', strings);
    assert.equal(edited.requestId, 'edited-request', 'edited submission should get new requestId');
    assert.equal(edited.prompt, '修改后的问题', 'edited submission should use updated text');
    assert.notEqual(edited.requestId, firstAttempt.requestId, 'edited requestId must differ from failed first attempt');
  });
}

// 测试目的：验证未确认的响应（如断网或非 JSON 响应）无论首次还是重试都保留 attempt。
// 测试方法：遍历 wasRetry 与常见状态码组合，传入 confirmed: false。
// 预期结果：均原样返回 attempt。
test('unconfirmed failures, including non-JSON response outcomes, retain attempts for both first sends and retries', () => {
  const attempt = attemptFor();
  for (const wasRetry of [false, true]) {
    for (const status of [0, 200, 401, 413, 502, 503]) {
      const retained = helpers.afterFailure(attempt, { wasRetry, status, confirmed: false });
      assert.equal(retained, attempt, `unconfirmed failure should retain attempt for wasRetry=${wasRetry}, status=${status}`);
    }
  }
});

// 测试目的：验证 409 冲突响应在任何情况下都保留原 attempt 以便恢复。
// 测试方法：组合 wasRetry 与 confirmed 调用 afterFailure(409)。
// 预期结果：始终保留原 attempt。
test('409 conflicts always preserve the original request even on a confirmed first-send failure', () => {
  const attempt = attemptFor();
  for (const wasRetry of [false, true]) {
    for (const confirmed of [false, true]) {
      assert.equal(helpers.afterFailure(attempt, { wasRetry, status: 409, confirmed }), attempt, `409 should keep attempt for wasRetry=${wasRetry}, confirmed=${confirmed}`);
    }
  }
});

// 测试目的：验证在恢复重试模式下所有错误状态码都保留原 attempt。
// 测试方法：对 wasRetry=true、confirmed=true 遍历各 HTTP 错误状态码。
// 预期结果：均原样返回 attempt。
test('a recovery attempt is retained for every confirmed failure status, including validation and startup failures', () => {
  const attempt = attemptFor();
  for (const status of [400, 401, 403, 404, 409, 413, 415, 500, 502, 503]) {
    assert.equal(helpers.afterFailure(attempt, { wasRetry: true, status, confirmed: true }), attempt, `recovery retry should retain attempt on status=${status}`);
  }
});

// 测试目的：验证旧版管理器页面地址可恢复历史草稿，但跨会话的 attempt 仍会被拦截。
// 测试方法：读取旧地址 dsh-resource://page/sideq 的本地记录以及伪造了跨会话 attempt 的记录。
// 预期结果：同会话旧记录成功还原，跨会话记录返回 null。
test('legacy manager addresses can recover old text, but foreign attempts are still rejected', () => {
  const address = 'dsh-resource://page/sideq', key = PREFIX + address;
  const saved = blank({ text: '旧版草稿', quote: '旧引用' });
  assert.deepEqual(normalize(helpers.read(address, 'parent-a', storage([[key, JSON.stringify(saved)]]), storage())), saved, 'legacy manager draft should be readable');
  const foreign = blank({ text: '旧版草稿', attempt: attemptFor('parent-b') });
  assert.equal(helpers.read(address, 'parent-a', storage([[key, JSON.stringify(foreign)]]), storage()), null, 'legacy draft with foreign attempt must be rejected');
});
