'use strict';
/**
 * 模型「编码能力」档位判定（0.7.3）
 * ---------------------------------------------------------------------------
 * 用途：模型下拉里如实展示每个模型能不能胜任编码，避免用户选了 1.5B 小模型
 *       做项目却得到答非所问的代码；选中弱模型时给出可一键切换的推荐。
 *
 * 原则：判定只看客观事实（参数量 + 是否原生工具接口 + 来源），
 *       不让模型自评，也不引入任何外部依赖。规则集中在这里，前端只展示。
 *
 * 档位：strong 擅长编码 / ok 可编码 / weak 编码较弱 / none 不具备
 */
const LEVELS = {
  strong: { label: '擅长编码', rank: 3 },
  ok: { label: '可编码', rank: 2 },
  weak: { label: '编码较弱', rank: 1 },
  none: { label: '不具备', rank: 0 },
};

/** 解析参数量：'7.6B' / '9.0B' / '1.5B' / 7.6 → 数值（单位 B）。 */
function parseParams(v) {
  if (typeof v === 'number' && isFinite(v)) return v;
  if (!v) return 0;
  const m = String(v).match(/(\d+(?:\.\d+)?)\s*[Bb]/i);
  return m ? parseFloat(m[1]) : 0;
}

/** 是否具备原生工具接口（能稳定落盘 / 跑命令 / 自修复）。 */
function isNative(model) {
  const m = model || {};
  return m.toolMode === 'native' || (Array.isArray(m.capability) && m.capability.includes('tools'));
}

/**
 * 给单个模型判档。
 * @returns {{level:string,label:string,params:number,native:boolean,reason:string}}
 */
function grade(model) {
  const m = model || {};
  if (m.source === 'cloud') {
    return {
      level: 'strong', label: LEVELS.strong.label, params: 0, native: true,
      reason: '云端模型通常具备完整编码能力（以实际配置为准）',
    };
  }
  const params = parseParams(m.paramSize || m.size || '');
  const native = isNative(m);
  let level;
  let reason;
  if (params >= 7 && native) {
    level = 'strong';
    reason = `${params}B 且支持原生工具接口，可稳定读写文件、跑测试并自修复`;
  } else if (params >= 7) {
    level = 'ok';
    reason = `${params}B 参数量够，但走文本协议调工具，编码可用、稳定性略低`;
  } else if (params >= 3 && native) {
    level = 'ok';
    reason = `${params}B 且支持原生工具接口，可做中小型编码任务`;
  } else if (params >= 3) {
    level = 'weak';
    reason = `${params}B 且走文本协议，复杂编码容易答非所问`;
  } else {
    level = 'weak';
    reason = params > 0 ? `${params}B 参数量偏小，难以完成完整编码闭环` : '参数量未知，按保守档位处理';
  }
  return { level, label: LEVELS[level].label, params, native, reason };
}

/**
 * 从候选模型里挑一个「擅长编码」的可用模型作为推荐。
 * 本地优先、参数量大者优先；排除当前选中的 ref。
 * @param {Array} models [{ref,label,source,usable,coding}]
 * @param {string} currentRef 当前选中的模型 ref
 */
function recommend(models, currentRef) {
  const cands = (Array.isArray(models) ? models : [])
    .filter((m) => m && m.usable !== false && m.ref && m.coding
      && m.coding.level === 'strong' && m.ref !== (currentRef || ''));
  if (!cands.length) return null;
  cands.sort((a, b) => {
    const cloudA = a.source === 'cloud' ? 1 : 0;
    const cloudB = b.source === 'cloud' ? 1 : 0;
    if (cloudA !== cloudB) return cloudA - cloudB;
    return (b.params || 0) - (a.params || 0);
  });
  const p = cands[0];
  return { ref: p.ref, label: p.label || p.name || p.id || p.ref, level: 'strong' };
}

module.exports = { LEVELS, parseParams, isNative, grade, recommend };
