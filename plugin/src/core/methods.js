// Parameterized TypeScript method templates: extraction from real repeated occurrences,
// TypeScript source generation, runtime binding and argument validation. Pure and deterministic.

import { fnv1a, cloneJson, isPlainObject, isScalar, deepEqual } from './util.js'
import { sanitizeIdentifier, toPascal, toCamel } from './text.js'

function isParamRef(value) {
  return isPlainObject(value) && Object.keys(value).length === 1 && typeof value.$param === 'string'
}

/**
 * Compare leaf structures of the same step across all real occurrences.
 * @returns {{ok: true, template: unknown, params: Array}|{ok:false, reason:string}}
 */
function analyzeStepArgs(toolName, stepIndex, argList) {
  if (argList.length === 0) return { ok: false, reason: `步骤 ${toolName} 没有参数样本` }
  for (const args of argList) {
    if (!isPlainObject(args)) return { ok: false, reason: `步骤 ${toolName} 的参数不是对象，不能参数化` }
  }
  const params = []
  const usedNames = new Map()

  function visit(path, keyName, values) {
    const first = values[0]
    const allEqual = values.every(v => deepEqual(v, first))
    if (Array.isArray(first)) {
      if (!allEqual) throw new Error(`步骤 ${toolName} 的参数 ${path || '(根)'} 是数组且跨出现不一致，结构不稳定`)
      return cloneJson(first)
    }
    if (isPlainObject(first)) {
      for (const v of values) {
        if (!isPlainObject(v)) throw new Error(`步骤 ${toolName} 的参数 ${path || '(根)'} 跨出现结构冲突`)
        const fk = Object.keys(first).sort().join(',')
        const vk = Object.keys(v).sort().join(',')
        if (fk !== vk) throw new Error(`步骤 ${toolName} 的参数 ${path || '(根)'} 键结构跨出现不一致`)
      }
      if (Object.keys(first).length === 0) return {}
      const out = {}
      for (const key of Object.keys(first)) {
        out[key] = visit(path ? `${path}.${key}` : key, key, values.map(v => v[key]))
        usedNames.set(key, (usedNames.get(key) ?? 0) + 1)
      }
      return out
    }
    if (allEqual) return first
    const kinds = new Set(values.map(v => typeof v))
    if (kinds.size !== 1 || !values.every(isScalar)) {
      throw new Error(`步骤 ${toolName} 的参数 ${path || '(根)'} 跨出现类型不同或不是标量，结构不稳定`)
    }
    // zero-variation arrays/objects never reach here; differing scalars become parameters
    let name = toCamel(keyName)
    if (!/^[a-zA-Z]/.test(name)) name = `p${name}`
    if (params.some(p => p.name === name && p.argPath !== path)) name = `${name}${params.length + 1}`
    const entry = {
      name,
      type: kinds.has('string') ? 'string' : kinds.has('number') ? 'number' : 'boolean',
      required: true,
      description: `步骤 ${stepIndex + 1}（${toolName}）参数 ${path}`,
      argPath: path,
      stepIndex,
    }
    params.push(entry)
    return { $param: name }
  }

  // Different steps that happen to share a leaf key must not collide on the same param name.
  const template = visit('', 'value', argList)
  return { ok: true, template, params }
}

/**
 * Build a MethodSpec from an ExperiencePoint with all of its real occurrences.
 * @returns {{ok:true, spec:object}|{ok:false, reason:string}}
 */
export function buildMethodCandidate(experience, version = 1) {
  const occurrences = Array.isArray(experience.occurrences) ? experience.occurrences : []
  const pattern = Array.isArray(experience.stepPattern) ? experience.stepPattern : []
  if (occurrences.length < 2 || pattern.length === 0) return { ok: false, reason: '重复出现次数不足或没有步骤模式' }
  const stepTools = pattern.map(s => s.tool)
  const perOccurrenceArgs = []
  for (const occurrence of occurrences) {
    const steps = occurrence?.parameters?.steps
    if (!Array.isArray(steps) || steps.length !== stepTools.length) {
      return { ok: false, reason: '某次出现缺少完整的步骤参数样本' }
    }
    for (let i = 0; i < steps.length; i += 1) {
      if (!steps[i] || steps[i].tool !== stepTools[i]) return { ok: false, reason: '各次出现的步骤工具序列不一致' }
    }
    perOccurrenceArgs.push(steps.map(s => s.arguments))
  }
  const templates = []
  const allParams = []
  try {
    for (let i = 0; i < stepTools.length; i += 1) {
      const argList = perOccurrenceArgs.map(args => args[i])
      const analysis = analyzeStepArgs(stepTools[i], i, argList)
      if (!analysis.ok) return analysis
      templates.push(analysis.template)
      allParams.push(...analysis.params)
    }
  } catch (error) {
    return { ok: false, reason: error.message }
  }
  // Ensure global uniqueness of parameter names across steps (add ordinal on collision).
  const taken = new Set()
  for (const p of allParams) {
    let candidate = p.name
    let n = 1
    while (taken.has(candidate)) {
      n += 1
      candidate = `${p.name}${n}`
    }
    if (candidate !== p.name) {
      p.name = candidate
      setParamNameAtPath(templates[p.stepIndex], p.argPath, candidate)
    }
    taken.add(p.name)
  }
  if (allParams.length === 0) return { ok: false, reason: '各次出现的参数完全相同，没有可参数化的输入' }

  const signature = `${experience.signature}|params:${allParams.map(p => `${p.name}:${p.type}`).join(',')}`
  const safe = sanitizeIdentifier(stepTools.join('_'), 36)
  const registeredToolName = `neuro_${safe}_${fnv1a(signature).slice(0, 4)}`
  const id = `method_${experience.id}`
  const spec = {
    id,
    experienceId: experience.id,
    name: registeredToolName,
    exportName: `run${toPascal(registeredToolName.replace(/^neuro_/, ''))}`,
    version,
    params: allParams.map(({ stepIndex, ...rest }) => ({ ...rest, stepIndex })),
    steps: templates.map((argsTemplate, index) => ({ index, tool: stepTools[index], argsTemplate })),
    tsFile: `methods/${experience.id}/v${version}.ts`,
    tsHash: '',
    registeredToolName,
    sourceOccurrenceIds: occurrences.map(o => o.episodeId),
  }
  return { ok: true, spec }
}

/** Replace the {$param} placeholder at a dotted argument path with a final parameter name. */
function setParamNameAtPath(template, argPath, newName) {
  const pathKeys = String(argPath ?? '').split('.').filter(Boolean)
  if (pathKeys.length === 0) return
  let cursor = template
  for (let i = 0; i < pathKeys.length - 1; i += 1) {
    if (cursor === null || typeof cursor !== 'object') return
    cursor = cursor[pathKeys[i]]
  }
  const leaf = pathKeys[pathKeys.length - 1]
  if (cursor && typeof cursor === 'object' && isParamRef(cursor[leaf])) cursor[leaf] = { $param: newName }
}

/** Bind a step argsTemplate to concrete params (deep clone, {$param} → value). */
export function bindArgsTemplate(template, params) {
  if (isParamRef(template)) return params[template.$param]
  if (Array.isArray(template)) return template.map(item => bindArgsTemplate(item, params))
  if (isPlainObject(template)) {
    const out = {}
    for (const key of Object.keys(template)) out[key] = bindArgsTemplate(template[key], params)
    return out
  }
  return template
}

/** Validate caller-supplied args against the method params. Extra/missing/wrong-type are real errors. */
export function validateMethodArgs(spec, args) {
  const errors = []
  if (!isPlainObject(args)) return { ok: false, errors: ['参数必须是对象'] }
  const params = Array.isArray(spec.params) ? spec.params : []
  const allowed = new Set(params.map(p => p.name))
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) errors.push(`未知参数：${key}`)
  }
  for (const param of params) {
    const value = args[param.name]
    if (value === undefined || value === null) {
      if (param.required) errors.push(`缺少参数：${param.name}`)
      continue
    }
    if (typeof value !== param.type) errors.push(`参数 ${param.name} 应为 ${param.type}，实际为 ${value === null ? 'null' : typeof value}`)
  }
  return { ok: errors.length === 0, errors }
}

/** JSON Schema for ctx.tools.register parameters. */
export function methodToolParameters(spec) {
  const properties = {}
  const required = []
  for (const param of spec.params) {
    properties[param.name] = { type: param.type, description: param.description ?? `参数 ${param.name}` }
    if (param.required) required.push(param.name)
  }
  return { type: 'object', properties, required, additionalProperties: false }
}

export function describeMethod(spec, experience) {
  const names = spec.params.map(p => `${p.name}: ${p.type}`).join(', ')
  const steps = spec.steps.map((s, i) => `${i + 1}.${s.tool}`).join(' → ')
  const evidence = spec.sourceOccurrenceIds.join(', ')
  return `带参 TS 方法 ${spec.registeredToolName}（经验 ${spec.experienceId}，v${spec.version}，TS 产物 ${spec.tsFile}）。按已验证的顺序执行真实工具步骤：${steps}。只需传参数 { ${names} }。证据回合：${evidence}。方法由真实重复成功步骤自动生成并处于试用评估中；任一步骤失败会如实返回失败步骤与原因。${experience?.title ? ` 模式：${experience.title}` : ''}`
}

function tsKey(key) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key)
}

function tsValue(node, indent) {
  if (isParamRef(node)) return `params.${node.$param}`
  if (Array.isArray(node)) {
    if (node.length === 0) return '[]'
    return `[${node.map(item => tsValue(item, indent)).join(', ')}]`
  }
  if (isPlainObject(node)) {
    const keys = Object.keys(node)
    if (keys.length === 0) return '{}'
    const pad = '  '.repeat(indent + 1)
    const close = '  '.repeat(indent)
    return `{\n${keys.map(key => `${pad}${tsKey(key)}: ${tsValue(node[key], indent + 1)},`).join('\n')}\n${close}}`
  }
  return JSON.stringify(node)
}

/**
 * Generate the real TypeScript source artifact for a MethodSpec. This is a genuine, exportable
 * module (interfaces + typed async function); the Host interprets the same MethodSpec at runtime
 * and does not claim to compile TypeScript in-process.
 */
export function generateTypeScript(spec, meta = {}) {
  const lines = []
  const evidence = spec.sourceOccurrenceIds.join(', ')
  lines.push(`// Generated by neuro-memory from experience ${spec.experienceId} v${spec.version}. Evidence: ${evidence}.`)
  lines.push(`// Tools: ${spec.steps.map(s => s.tool).join(' -> ')}. Method: ${spec.registeredToolName}.`)
  lines.push('// This file is a real, exportable TypeScript artifact; the Host executes the same MethodSpec by binding params.')
  lines.push('')
  lines.push('export interface NeuroMethodParams {')
  for (const p of spec.params) lines.push(`  ${p.name}: ${p.type}`)
  lines.push('}')
  lines.push('')
  lines.push('export interface NeuroToolInvoker {')
  lines.push('  call(tool: string, args: Record<string, unknown>): Promise<unknown>')
  lines.push('}')
  lines.push('')
  lines.push(`export async function ${spec.exportName}(params: NeuroMethodParams, tools: NeuroToolInvoker): Promise<unknown[]> {`)
  lines.push('  const out: unknown[] = []')
  for (const step of spec.steps) {
    lines.push(`  // step ${step.index + 1}: ${step.tool}`)
    lines.push(`  out.push(await tools.call(${JSON.stringify(step.tool)}, ${tsValue(step.argsTemplate, 1)}))`)
  }
  lines.push('  return out')
  lines.push('}')
  lines.push('')
  const ts = lines.join('\n')
  spec.tsHash = fnv1a(ts)
  return ts
}

/** Compact template preview for the evidence document. */
export function summarizeArgTemplate(argsTemplate) {
  try {
    const text = JSON.stringify(argsTemplate)
    return text.length > 240 ? `${text.slice(0, 240)}…` : text
  } catch {
    return ''
  }
}
