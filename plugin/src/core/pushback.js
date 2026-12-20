// Explicit content pushback detection. Only real user messages are passed here.
// Tone, urgency and pure emotion words are never rules and carry no weight.

import { PUSHBACK_RULES_VERSION } from './constants.js'

const CONTENT_RULES = [
  ['content-negation', ['不对', '错了', '不是这样', '不是我要的', '你搞错', '理解错', '不符合', '不能用', '不正确', '漏了', '忘了', '没改', '还是不行', '又错', '仍然错']],
  ['reject-redo', ['重做', '重新做', '返工', '退回', '改回', '白做', '全部重来', '重来', '再改一遍']],
]

const EN_RULE = ['content-en', [/\bthat['’]s wrong\b/i, /\bincorrect\b/i, /\bredo\b/i, /\brework\b/i, /\brevert\b/i, /\bdidn['’]t fix\b/i, /\bstill broken\b/i, /\bnot what i asked\b/i]]

export { PUSHBACK_RULES_VERSION }

/**
 * @returns {{matchedRule: string, matchedText: string, ruleVersion: string} | null}
 */
export function matchPushback(text) {
  if (typeof text !== 'string' || text.trim().length === 0) return null
  const value = text
  for (const [ruleId, literals] of CONTENT_RULES) {
    for (const literal of literals) {
      if (value.includes(literal)) return { matchedRule: ruleId, matchedText: literal, ruleVersion: PUSHBACK_RULES_VERSION }
    }
  }
  for (const pattern of EN_RULE[1]) {
    const m = value.match(pattern)
    if (m) return { matchedRule: EN_RULE[0], matchedText: m[0], ruleVersion: PUSHBACK_RULES_VERSION }
  }
  return null
}

/** User explicitly rejecting a plugin restriction ("不用/没必要/直接做"). Used only as a false-positive proxy. */
export function matchAntiRestriction(text, options = {}) {
  if (typeof text !== 'string') return null
  // RV-08: only expressions directed at the restriction itself count (not e.g. "不用表格").
  const direct = text.match(/(?:不用|没必要|不需要|别|不要)(?:再)?(?:限制|拦|拦截|打回|管我|管这件事)|(?:放开|取消|解除)(?:这个)?(?:限制|规则|拦截)|谁让你拦|多此一举|别管我|少管我/u)
  if (direct) return direct[0]
  // Or an explicit rejection naming the denied tool itself after a deny.
  const toolName = options && typeof options.toolName === 'string' ? options.toolName : ''
  if (toolName && text.includes(toolName) && /(不用|没必要|不需要|直接做|直接放行|别管|放开)/u.test(text)) {
    const m = text.match(/(不用|没必要|不需要|直接做|直接放行|别管|放开)/u)
    return m ? m[0] : toolName
  }
  return null
}

export function explainPushbackRule(ruleId) {
  return {
    'content-en': '英文内容否定/退回表达',
    'content-negation': '明确内容否定（漏/错/不符合等）',
    'reject-redo': '明确退回/返工要求',
  }[ruleId] ?? ruleId
}
