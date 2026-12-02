'use strict';
/*
 * 把「文档生成」并入智能问答的纯逻辑层：
 *   ① 判断这一轮是不是要生成文档（显式模式按钮 / 自然语言）
 *   ② 从当前对话里整理出可供撰写的素材
 *   ③ 把附件资料 + 对话素材合成注入提示词的上下文
 *   ④ 生成气泡里的简短说明文字
 *
 * 这里刻意不 require 任何后端模块：全部是纯函数，方便单测，
 * 也方便以后换一套意图判定而不动 SSE / 落库逻辑。
 */

const TYPE_LABEL = { word: 'Word 文档', ppt: 'PPT 演示文稿', excel: 'Excel 表格' };

// 文档名词：既是意图信号，也是格式推断依据
const DOC_NOUN = '(?:word|docx?|pptx?|excel|xlsx?|演示文稿|幻灯片|电子表格|数据表|表格|文档|报告|方案|总结|汇报|纪要|说明书|材料|文稿)';
const VERB = '(?:生成|撰写|写|做|制作|整理|起草|输出|导出|转成|做成|形成|拟|编)';

// 强意图：动作词 +（可选的「成」/数量词）+ 有限修饰 + 文档名词
// 例：写一份关于新能源的报告 / 生成 Word 文档 / 做个 PPT 介绍公司 / 导出 Excel
const STRONG_RE = new RegExp(
  `${VERB}[成出]?\\s*(?:一?[份个篇张套])?\\s*(?:[\\u4e00-\\u9fa5A-Za-z0-9与和及的关于、, ]{0,18}?)?${DOC_NOUN}`, 'i'
);
// 「把上面的内容整理成一份报告」这类把字句
const CONVERT_RE = new RegExp(`(?:把|将)[^，。]{0,30}?(?:整理|写|做|转|编|改)成[^，。]{0,12}?${DOC_NOUN}`, 'i');
// 纯知识型提问：即使出现了「生成」「Word」也不该当成写文档
const ASK_RE = /(怎么用|如何使用|是什么|什么意思|为什么|区别|教程|打不开|报错|哪个好|怎么设置|能不能解释|如何)/;
// 明确的「有素材要落笔」信号：出现这些词时，即便句子像提问也按生成处理
const MATERIAL_RE = /(一份|一篇|上面的内容|以上内容|刚才|这段|附件|当前对话|这些资料|这份)/;
// 只描述素材来源、本身不是主题的词
const REFERENCE_RE = /^(?:根据|基于|结合)?\s*(?:上面的?|以上|刚才的?|刚才聊的?|当前|这段|这些|这份|那个|附件|上传的?|对话|内容|资料|它)+$/;
// 只剩格式名 / 文档通名时，说明用户没给具体主题，交给后端用「当前对话整理」兜底
const GENERIC_THEME_RE = /^(?:word|docx?|pptx?|excel|xlsx?|文档|报告|方案|总结|汇报|纪要|说明书|材料|文稿|演示文稿|幻灯片|电子表格|数据表|表格|文件|内容|资料|东西|一份|一个|一篇)+$/i;

const POLITE_RE = /^(?:(?:请|帮我|麻烦(?:你)?|给我|能不能|可以|劳驾)[，,、]?\s*)+/;
const TIME_RE = /^(?:现在|接下来|立刻|马上|顺便)[，,]?\s*/;

function normType(v) {
  const s = String(v || '').toLowerCase();
  if (/^(ppt|pptx|slide|演示|幻灯)/.test(s)) return 'ppt';
  if (/^(excel|xlsx?|sheet|表格|数据)/.test(s)) return 'excel';
  if (/^(word|docx?|doc|文档|报告)/.test(s)) return 'word';
  return '';
}

/** 从原句里推断文档格式；没有明确信号时默认 word */
function inferDocType(text) {
  const s = String(text || '');
  if (/pptx?|幻灯片|演示文稿|presentation/i.test(s)) return 'ppt';
  if (/excel|xlsx?|电子表格|数据表|表格/i.test(s)) return 'excel';
  return 'word';
}

function tidy(s) {
  return String(s || '')
    .replace(/^[「『"'"'《<【\[\s]+/, '')
    .replace(/[」』"'"'》>】\]\s。！!？?；;，,]+$/g, '')
    .replace(/^(?:关于|一份|一个|一篇|主题是|标题是|名称是)[：:\s]*/, '')
    .replace(/^(?:根据|基于|结合)[^，。]{0,12}?(?:内容|资料|附件|对话)[，,、]?\s*/, '')
    .replace(/(?:吧|呀|啊|哈|啦|谢谢|thanks)$/i, '')
    .trim();
}

function usableTheme(s) {
  let t = tidy(s);
  // 「根据附件生成一份总结」→ tidy 去掉引用前缀后还会残留动作词，再剥一层
  t = t.replace(new RegExp(`^${VERB}[成出]?\\s*(?:一?[份个篇张套])?\\s*`, 'i'), '').trim();
  t = t.replace(/的$/, '').replace(/的(研究|分析|调查|规划|设计)/, '$1').trim();
  if (!t || t.length < 2) return '';
  if (REFERENCE_RE.test(t) || GENERIC_THEME_RE.test(t.replace(/\s+/g, ''))) return '';
  return t.slice(0, 80);
}

/**
 * 从一句命令里抠出文档主题。
 * 生成引擎会把它用作文档标题，所以要尽量去掉「帮我写一份…」这类指令词。
 */
function extractTheme(raw, docType) {
  const s = String(raw || '').replace(POLITE_RE, '').replace(TIME_RE, '').trim();

  // 「关于 XXX 的报告」——最干净的一类
  const about = s.match(/关于(.{2,60}?)的(?:一份|一个|一篇)?(?:报告|文档|材料|方案|总结|PPT|Excel|表格|演示文稿)/i);
  if (about) return usableTheme(about[1]);

  // 「写一份《2026 产品规划》的报告」/「生成 2026 产品规划 Word 文档」
  const cmd = s.match(new RegExp(
    `^${VERB}[成出]?\\s*(?:一?[份个篇张套])?\\s*(.+?)\\s*${DOC_NOUN}(.*)$`, 'i'
  ));
  if (cmd) {
    const before = usableTheme(cmd[1]);
    if (before) {
      // 「一份项目汇报」只抠出「项目」时把文档名词拼回去，别拿两个字当标题
      if (before.length >= 4) return before;
      const noun = (cmd[0].match(new RegExp(DOC_NOUN, 'i')) || [])[0] || '';
      const combined = usableTheme(before + noun);
      if (combined) return combined;
    }
    const after = usableTheme(cmd[2]);
    if (after) return after;
  }

  // 「把上面的内容整理成一份项目汇报」
  const conv = s.match(/^(?:把|将)(.+?)(?:整理|写|做|转|编|改)成(.+)$/);
  if (conv) {
    // 「一份项目汇报」→「项目汇报」；「一份总结」/「PPT」→ 通用词，判空后走兜底主题
    let tail = conv[2].replace(/^[成]?\s*(?:一?[份个篇张套])?\s*(?:关于)?\s*/, '').trim();
    const t = usableTheme(tail);
    if (t) return t;
    const head = usableTheme(conv[1]);
    if (head) return head;
    // 把字句里全是「上面的内容 / 这份附件」这类指代：没给主题，别把整句当标题
    return '';
  }

  // 兜底：整句去掉动词前缀就是主题
  const flat = s.replace(new RegExp(`^${VERB}[成出]?\\s*`, 'i'), '');
  return usableTheme(flat);
}

/**
 * 判定本轮是否要生成文档。
 * @param {string} text 用户这一轮真正说的话
 * @param {object} opts { docMode: 'word'|'ppt'|'excel'|true } 问答页「生成文档」按钮的状态
 * @returns {{want:boolean, docType:string, theme:string, source:string, explicit:boolean, label:string}}
 */
function detectIntent(text, opts = {}) {
  const raw = String(text || '').trim();
  const modeType = normType(opts.docMode === true ? 'word' : opts.docMode);
  const explicit = !!modeType;

  if (explicit) {
    return {
      want: true,
      docType: modeType,
      theme: extractTheme(raw, modeType) || '当前对话整理',
      source: 'mode',
      explicit: true,
      label: TYPE_LABEL[modeType],
    };
  }

  if (!raw || raw.length > 300) return { want: false, source: '', docType: 'word', theme: '', label: '' };
  const strong = STRONG_RE.test(raw) || CONVERT_RE.test(raw);
  if (!strong) return { want: false, source: '', docType: 'word', theme: '', label: '' };
  // 「怎么用 Word 生成目录」这类提问：有文档名词但不是要产出文件
  if (ASK_RE.test(raw) && !MATERIAL_RE.test(raw)) {
    return { want: false, source: '', docType: 'word', theme: '', label: '' };
  }
  const docType = inferDocType(raw);
  return {
    want: true,
    docType,
    theme: extractTheme(raw, docType) || '当前对话整理',
    source: 'natural',
    explicit: false,
    label: TYPE_LABEL[docType],
  };
}

/**
 * 把最近若干轮问答整理成文档素材。
 * 默认排除最后一条用户消息——那条是本轮的生成命令，不是素材。
 */
function buildChatMaterial(messages, opts = {}) {
  const maxTurns = Math.max(1, Math.min(20, Number(opts.maxTurns) || 6));
  const maxChars = Math.max(200, Math.min(20000, Number(opts.maxChars) || 6000));
  const perMsg = Math.max(80, Math.min(3000, Number(opts.perMsg) || 700));
  let list = (Array.isArray(messages) ? messages : []).filter(
    (m) => m && (m.role === 'user' || m.role === 'assistant') && String(m.content || '').trim()
  );
  if (opts.excludeLastUser !== false) {
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].role === 'user') { list = list.slice(0, i); break; }
    }
  }
  const picked = list.slice(-maxTurns * 2);
  const lines = picked.map((m) => {
    const who = m.role === 'user' ? '用户' : '助手';
    const body = String(m.content || '').replace(/\s+/g, ' ').replace(/\*\*/g, '').trim().slice(0, perMsg);
    return `${who}：${body}`;
  });
  let text = lines.join('\n');
  // 超预算时保留最近的对话，别把开头一堆旧内容塞进提示词
  if (text.length > maxChars) text = text.slice(-maxChars);
  return { text, count: picked.length, turns: Math.ceil(picked.length / 2) };
}

/** 附件资料 + 当前对话素材 → 注入 gen 引擎的 attachCtx */
function composeContext({ attachText = '', chatText = '' } = {}) {
  const parts = [];
  const a = String(attachText || '').trim();
  const c = String(chatText || '').trim();
  if (a) parts.push(a);
  if (c) parts.push('【当前对话素材（供撰写文档参考）】\n' + c);
  return parts.join('\n\n');
}

/** 气泡正文：只说清产出了什么、依据是什么，真正的正文在下载文件里 */
function describeResult({ meta, intent, attachCount = 0, chatTurns = 0 } = {}) {
  const m = meta || {};
  const bits = [];
  bits.push(`已按主题《${intent.theme || '当前对话整理'}》生成 ${intent.label || TYPE_LABEL[intent.docType] || '文档'}，共 ${m.sectionCount || 0} 章。`);
  const sources = [];
  if (attachCount) sources.push(`${attachCount} 个附件`);
  if (chatTurns) sources.push(`最近 ${chatTurns} 轮对话`);
  if (sources.length) bits.push(`撰写依据：${sources.join(' + ')}。`);
  const refN = Array.isArray(m.references) ? m.references.length : 0;
  if (refN) bits.push(`文末已附参考来源 ${refN} 条。`);
  bits.push('点击下方卡片下载，或到「文档生成」页继续修改、回退版本。');
  return bits.join('\n');
}

module.exports = {
  TYPE_LABEL,
  normType,
  inferDocType,
  extractTheme,
  detectIntent,
  buildChatMaterial,
  composeContext,
  describeResult,
};
