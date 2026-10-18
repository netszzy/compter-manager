// 前后端共享（浏览器直接 import，后端 require）：不得引用任何模块，不得使用顶层 await。
// 测量结果（Measure）的解释只在这里做一次：已知 / 下界 / 未知 / 不存在 / 本次未采集。
// 未完成或有拒绝访问时，0 字节是「未知」而不是 0；有数字时只能说「至少」。

const isNum = v => typeof v === 'number' && Number.isFinite(v);

export const MEASURE_LABEL = Object.freeze({
  uncollected: '本次未采集',
  missing: '不存在',
  denied: '未知（当前权限无法读取）',
  incomplete: '未知（扫描未完成）',
});

/**
 * @returns {{state:'uncollected'|'missing'|'unknown'|'lower'|'known', bytes:number|null, reason:'denied'|'incomplete'|null}}
 */
export function measureState(m, field = 'allocatedBytes') {
  if (!m || typeof m !== 'object') return { state: 'uncollected', bytes: null, reason: null };
  if (m.exists === false) return { state: 'missing', bytes: 0, reason: null };
  const bytes = isNum(m[field]) ? m[field] : null;
  const denied = isNum(m.denied) && m.denied > 0;
  const incomplete = m.complete === false;
  if (bytes == null || ((incomplete || denied) && bytes === 0)) {
    return { state: 'unknown', bytes: null, reason: denied ? 'denied' : 'incomplete' };
  }
  if (incomplete || denied) return { state: 'lower', bytes, reason: denied ? 'denied' : 'incomplete' };
  return { state: 'known', bytes, reason: null };
}

/** 按指定的字节写法把测量结果写成一句话。 */
export function measureText(m, format, field = 'allocatedBytes') {
  const s = measureState(m, field);
  if (s.state === 'known') return format(s.bytes);
  if (s.state === 'lower') return `至少 ${format(s.bytes)}`;
  if (s.state === 'unknown') return MEASURE_LABEL[s.reason];
  return MEASURE_LABEL[s.state];
}
