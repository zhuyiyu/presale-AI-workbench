import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NEWS_QUOTE_FIELDS,
  resolveNewsQuoteContent,
  type QuoteSourceDescriptor,
} from '../src/index.js';

test('news quote source contract: entityType news descriptor and body/translation whitelist', () => {
  const descriptor: QuoteSourceDescriptor = {
    entityType: 'news',
    entityId: 'news_demo_1',
    projectId: null,
    field: 'body',
    version: 7,
  };
  assert.equal(descriptor.entityType, 'news');
  assert.deepEqual([...NEWS_QUOTE_FIELDS], ['body', 'translation']);
});

test('resolveNewsQuoteContent matches trusted news field precedence and derives stable content version', () => {
  const data = {
    title: '可信英文标题',
    body: 'Original body FACT-BODY-001 with detail.',
    translation: '  中文译文 FACT-TRANS-002  ',
    summary: '摘要 MARK-SUM',
  };
  const ai = { translation: 'AI 缓存译文（不应覆盖 data）' };
  const c1 = resolveNewsQuoteContent(data, ai);
  assert.equal(c1.title, '可信英文标题');
  assert.equal(c1.body, 'Original body FACT-BODY-001 with detail.');
  assert.equal(c1.translation, '中文译文 FACT-TRANS-002');
  assert.ok(Number.isInteger(c1.version) && c1.version >= 1);

  const same = resolveNewsQuoteContent({ ...data }, { ...ai });
  assert.equal(same.version, c1.version);
  // 非选文字段变化不影响内容版本。
  assert.equal(resolveNewsQuoteContent({ ...data, summary: '新摘要' }, ai).version, c1.version);
  // 正文、译文、标题任一变化必须产生新版本（失效保护）。
  assert.notEqual(resolveNewsQuoteContent({ ...data, body: `${data.body} changed` }, ai).version, c1.version);
  assert.notEqual(resolveNewsQuoteContent({ ...data, translation: '改写后的译文' }, {}).version, c1.version);
  assert.notEqual(resolveNewsQuoteContent({ ...data, title: '新标题' }, ai).version, c1.version);

  // data.translation 缺失时回退 ai_cache_json 中的译文；非对象输入安全降级。
  const fromAi = resolveNewsQuoteContent({ title: 'T', content: 'body-via-content' }, { translationZh: '来自AI译文的句子' });
  assert.equal(fromAi.body, 'body-via-content');
  assert.equal(fromAi.translation, '来自AI译文的句子');
  const safe = resolveNewsQuoteContent(null, 'bad');
  assert.equal(safe.body, '');
  assert.equal(safe.translation, '');
  assert.ok(Number.isInteger(safe.version) && safe.version >= 1);
});
