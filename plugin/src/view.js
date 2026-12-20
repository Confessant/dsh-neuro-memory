// 经验定级台 — 实时只读控制台。
// 第一屏只有：标题、一句副标题、一张真实对话列表、底部策略口径一行、实时状态一行。
// 数据只来自 core 的只读接口（GET /api/neuro-memory/console 与 /evidence），不内置任何示例行。
// 右两列默认各只显示一条摘要（惩罚点优先限制级，否则第一条；经验点取第一条）。
// 唯一交互都在单元格内：点标题就地展开该条的只读证据；多项时点「另 N 项」展开完整列表。

export function createPanelIcon(React) {
  const h = React.createElement
  return function ExperienceGradingPanelIcon(props) {
    const size = props && props.size ? props.size : 18
    return h('svg', {
      width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
      stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
      'aria-hidden': 'true',
    }, [
      h('path', { key: 'a', d: 'M5 7h14' }),
      h('path', { key: 'b', d: 'M5 12h14' }),
      h('path', { key: 'c', d: 'M5 17h14' }),
      h('circle', { key: 'd', cx: 8.5, cy: 7, r: 1.3 }),
      h('circle', { key: 'e', cx: 15.5, cy: 12, r: 1.3 }),
      h('circle', { key: 'f', cx: 10.5, cy: 17, r: 1.3 }),
    ])
  }
}

export function createView(React) {
  const h = React.createElement
  const Fragment = React.Fragment
  const useState = React.useState
  const useEffect = React.useEffect
  const useRef = React.useRef

  // 构建时由 scripts/build.mjs 注入；直接导入源码做单元测试时允许为空。
  const css = typeof CSS_TEXT === 'undefined' ? '' : CSS_TEXT

  const TITLE = '经验定级台'
  const SUBTITLE = '同任务量下看时间、问题、反驳和返工，给惩罚点和经验点定级，慢慢调整策略。'
  const COLUMNS = ['对话 / 任务量', '对话时间', '问题量', '用户反驳', '返工量', '惩罚点 → 级别', '经验点 → 收束']

  function chip(tone, label, extraClass) {
    return h('span', { className: 'mg-chip mg-tone-' + tone + (extraClass ? ' ' + extraClass : '') }, label)
  }

  // 数字保持原样输出，只把主数值与单位拆成两个可分别着色的 span（textContent 不变）。
  function metricSpan(text) {
    const raw = typeof text === 'string' && text ? text : '—'
    const className = raw === '—' || isZeroValue(raw) ? 'mg-ledger-zero' : 'mg-ledger-num'
    const match = /^([+-]?\d[\d.,]*)\s*(.*)$/.exec(raw)
    if (match && match[2]) {
      return h('span', { className },
        h('span', { className: 'mg-metric-value' }, match[1]), ' ',
        h('span', { className: 'mg-metric-unit' }, match[2]))
    }
    return h('span', { className }, raw)
  }

  function countSpan(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return h('span', { className: 'mg-ledger-zero' }, '—')
    return h('span', { className: value === 0 ? 'mg-ledger-zero' : 'mg-ledger-num' }, String(value))
  }

  function findingTitle(kind, item, isOpen, onToggle, conversationId) {
    const record = isRecord(item) ? item : {}
    const fallback = kind === 'penalty' ? '未命名惩罚点' : '未命名经验点'
    const text = trimText(record.title) || fallback
    const open = Boolean(isOpen)
    const interactive = Boolean(conversationId && record.id)
    const props = {
      className: 'mg-evidence-trigger' + (open ? ' is-open' : '') + (interactive ? '' : ' is-static'),
      'data-evidence-trigger': kind,
    }
    if (interactive) {
      props.tabIndex = 0
      props['aria-expanded'] = open ? 'true' : 'false'
      props.onClick = () => onToggle(conversationId, kind, record.id)
      props.onKeyDown = event => {
        if (!event || (event.key !== 'Enter' && event.key !== ' ')) return
        if (typeof event.preventDefault === 'function') event.preventDefault()
        onToggle(conversationId, kind, record.id)
      }
    }
    return h('span', props, text)
  }

  function findingNode(kind, point, index, conversationId, isOpen, onToggle, isPrimary) {
    const repeat = kind === 'experience' ? repetitionText(point.repetitionCount) : ''
    return h('div', {
      className: 'mg-finding' + (isPrimary ? ' mg-finding-primary' : ''),
      key: trimText(point.id) || kind + '-' + index,
      'data-finding-kind': kind,
      'data-finding-id': trimText(point.id) || undefined,
      'data-level': trimText(point.level) || undefined,
    }, findingTitle(kind, point, isOpen(kind, point.id), onToggle, conversationId),
      repeat ? h('span', { className: 'mg-repeat' }, repeat) : null,
      chip(kind === 'penalty' ? penaltyTone(point.level) : experienceTone(point.level),
        kind === 'penalty' ? penaltyLevelLabel(point.level) : experienceLevelLabel(point.level), 'mg-finding-chip'))
  }

  function findingsCell(kind, row, conversationId, isOpen, onToggle, listOpen, onToggleList) {
    const raw = kind === 'penalty' ? row && row.penaltyPoints : row && row.experiencePoints
    const points = Array.isArray(raw) ? raw.filter(isRecord) : []
    if (points.length === 0) {
      return h('span', { className: 'mg-ledger-none' }, kind === 'penalty' ? NO_PENALTY_TEXT : NO_EXPERIENCE_TEXT)
    }
    const primaryIndex = primaryFindingIndex(points, kind)
    const extras = []
    points.forEach((point, index) => { if (index !== primaryIndex) extras.push({ point, index }) })
    const expanded = extras.length > 0 && Boolean(listOpen)
    const label = kind === 'penalty' ? '惩罚点' : '经验点'
    const children = [findingNode(kind, points[primaryIndex], primaryIndex, conversationId, isOpen, onToggle, true)]
    if (expanded) {
      children.push(h('div', { className: 'mg-finding-list', key: 'more:' + kind },
        extras.map(extra => findingNode(kind, extra.point, extra.index, conversationId, isOpen, onToggle, false))))
    }
    if (extras.length > 0) {
      const toggle = {
        className: 'mg-findings-toggle' + (expanded ? ' is-open' : ''),
        key: 'toggle',
        'data-finding-toggle': kind,
        'aria-expanded': expanded ? 'true' : 'false',
      }
      if (conversationId) {
        toggle.tabIndex = 0
        toggle['aria-label'] = expanded ? '收起' + label + '完整列表' : '展开其余 ' + extras.length + ' 项' + label
        toggle.onClick = () => onToggleList(conversationId, kind)
        toggle.onKeyDown = event => {
          if (!event || (event.key !== 'Enter' && event.key !== ' ')) return
          if (typeof event.preventDefault === 'function') event.preventDefault()
          onToggleList(conversationId, kind)
        }
      }
      children.push(h('span', toggle, expanded ? '收起' : '另 ' + extras.length + ' 项'))
    }
    return h('div', { className: 'mg-findings' + (expanded ? ' is-expanded' : '') }, ...children)
  }

  // ── 行内证据（只读） ─────────────────────────────────────────────

  function evidenceSection(title, children) {
    const items = (Array.isArray(children) ? children : [children]).filter(Boolean)
    if (items.length === 0) return null
    // 以多个静态子节点传入，数组元素无需额外 key，也不会触发 React 的 key 警告。
    return h('section', { className: 'mg-evidence-section' },
      h('h3', { className: 'mg-evidence-heading' }, title),
      ...items)
  }

  function factRow(label, value, asQuote) {
    const text = trimText(value)
    if (!text) return null
    return h('div', { className: 'mg-fact' },
      h('span', { className: 'mg-fact-label' }, label),
      asQuote ? h('q', { className: 'mg-fact-quote' }, text) : h('span', { className: 'mg-fact-value' }, text))
  }

  function plainList(label, lines) {
    const items = (Array.isArray(lines) ? lines : []).map(trimText).filter(Boolean)
    if (items.length === 0) return null
    return h('div', { className: 'mg-fact' },
      h('span', { className: 'mg-fact-label' }, label),
      h('ul', { className: 'mg-plain-list' }, items.map((line, index) => h('li', { key: index }, line))))
  }

  function quoteList(evidence) {
    const list = Array.isArray(evidence) ? evidence.filter(isRecord) : []
    if (list.length === 0) return null
    return h('ul', { className: 'mg-quotes' }, list.map((item, index) => {
      const meta = []
      const sessionId = trimText(item.sessionId)
      if (sessionId) meta.push('会话 ' + sessionId)
      if (typeof item.seq === 'number' && Number.isFinite(item.seq)) meta.push('事件 #' + item.seq)
      meta.push(roleText(item.role))
      const time = clockText(item.time)
      if (time !== '--:--:--') meta.push(time)
      return h('li', { className: 'mg-quote', key: index },
        h('span', { className: 'mg-quote-meta' }, meta.join(' · ')),
        h('q', { className: 'mg-quote-text' }, trimText(item.text) || '（无文本）'),
        item.truncated === true ? h('span', { className: 'mg-quote-note' }, '截断预览，完整原文见原始日志') : null)
    }))
  }

  function historyList(history) {
    const list = Array.isArray(history) ? history.filter(isRecord) : []
    if (list.length === 0) return null
    const recent = list.slice(-3).map(historyText).filter(Boolean)
    if (recent.length === 0) return null
    return h('ol', { className: 'mg-history' }, recent.map((line, index) => h('li', { key: index }, line)))
  }

  function taskBlock(doc) {
    const tasks = Array.isArray(doc && doc.tasks) ? doc.tasks : []
    const lines = tasks.map(taskLineText).filter(Boolean)
    return plainList('任务归类', lines)
  }

  function penaltyEvidenceBody(doc, entry) {
    const facts = isRecord(entry.facts) ? entry.facts : {}
    const inference = isRecord(entry.inference) ? entry.inference : {}
    const consequence = consequenceText(facts)
    const pushbackSeq = typeof facts.pushbackSeq === 'number' && Number.isFinite(facts.pushbackSeq) ? '#' + facts.pushbackSeq : ''
    const factNodes = evidenceSection(EVIDENCE_FACTS_HEADING, [
      factRow('用户原话', facts.userQuote, true),
      factRow('反驳事件', pushbackSeq),
      consequence ? h('div', { className: 'mg-fact' },
        h('span', { className: 'mg-fact-label' }, '实际后果'),
        h('span', { className: 'mg-fact-value' }, consequence)) : null,
      quoteList(entry.evidence),
    ])
    const inferenceNodes = evidenceSection(EVIDENCE_INFERENCE_HEADING, [
      factRow('级别理由', inference.whyLevel),
      factRow('可核验前提', inference.safeguardBasis),
      taskBlock(doc),
    ])
    const historyNodes = evidenceSection(EVIDENCE_HISTORY_HEADING, [historyList(entry.history)])
    return h('div', { className: 'mg-evidence-body' }, factNodes, inferenceNodes, historyNodes)
  }

  function experienceEvidenceBody(doc, entry) {
    const inference = isRecord(entry.inference) ? entry.inference : {}
    const method = isRecord(entry.method) ? entry.method : null
    const occurrences = Array.isArray(entry.occurrences) ? entry.occurrences.map(occurrenceText).filter(Boolean) : []
    const steps = Array.isArray(entry.steps) ? entry.steps.map(stepText).filter(Boolean) : []
    const factNodes = evidenceSection(EVIDENCE_FACTS_HEADING, [
      plainList('重复发生', occurrences),
      plainList('方法步骤', steps),
      factRow('方法登记', methodText(method)),
      factRow('方法参数', methodParamText(method)),
      quoteList(entry.evidence),
    ])
    const inferenceNodes = evidenceSection(EVIDENCE_INFERENCE_HEADING, [
      factRow('收束理由', inference.whyLevel),
      taskBlock(doc),
    ])
    const historyNodes = evidenceSection(EVIDENCE_HISTORY_HEADING, [historyList(entry.history)])
    return h('div', { className: 'mg-evidence-body' }, factNodes, inferenceNodes, historyNodes)
  }

  function evidencePanel(state, item, kind) {
    const record = isRecord(item) ? item : {}
    const isPenalty = kind === 'penalty'
    const title = trimText(record.title) || (isPenalty ? '未命名惩罚点' : '未命名经验点')
    const repeat = isPenalty ? '' : repetitionText(record.repetitionCount)
    const head = h('div', { className: 'mg-evidence-head' },
      h('span', { className: 'mg-evidence-kind' }, isPenalty ? EVIDENCE_KIND_PENALTY : EVIDENCE_KIND_EXPERIENCE),
      h('span', { className: 'mg-evidence-title' }, title),
      repeat ? h('span', { className: 'mg-evidence-repeat' }, repeat) : null,
      chip(isPenalty ? penaltyTone(record.level) : experienceTone(record.level),
        isPenalty ? penaltyLevelLabel(record.level) : experienceLevelLabel(record.level)))

    let content
    if (!state || state.status === 'loading') {
      content = h('p', { className: 'mg-evidence-note' }, EVIDENCE_LOADING_TEXT)
    } else if (state.status === 'error') {
      content = h('p', { className: 'mg-evidence-note is-error', role: 'note' }, EVIDENCE_ERROR_TEXT)
    } else {
      const entry = findEvidenceEntry(state.doc, kind, record.id)
      if (!entry) content = h('p', { className: 'mg-evidence-note' }, EVIDENCE_MISSING_TEXT)
      else content = isPenalty ? penaltyEvidenceBody(state.doc, entry) : experienceEvidenceBody(state.doc, entry)
    }
    return h('div', { className: 'mg-evidence' }, head, content)
  }

  // ── 主视图 ───────────────────────────────────────────────────────

  return function ExperienceGradingView() {
    const [snapshot, setSnapshot] = useState(null)
    const [phase, setPhase] = useState('connecting')
    const [expanded, setExpanded] = useState({})
    const [openLists, setOpenLists] = useState({})
    const [evidence, setEvidence] = useState({})
    const evidenceRef = useRef({})
    evidenceRef.current = evidence
    const aliveRef = useRef(true)
    const evidenceControllers = useRef({})

    // 轮询：首次立即拉取；上一轮结束后才排下一轮（不重叠）；隐藏时暂停，可见时立即拉一次。
    useEffect(() => {
      let disposed = false
      let timer = null
      let inFlight = false
      let wantNow = false
      let currentController = null
      let visible = !(typeof document !== 'undefined' && document.visibilityState === 'hidden')

      const clearTimer = () => {
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
      }

      const schedule = delay => {
        clearTimer()
        if (disposed || !visible) return
        timer = setTimeout(run, delay)
      }

      const run = async () => {
        if (disposed || !visible) return
        if (inFlight) {
          wantNow = true
          return
        }
        clearTimer()
        inFlight = true
        wantNow = false
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        currentController = controller
        try {
          const init = { method: 'GET', cache: 'no-store', headers: { accept: 'application/json' } }
          if (controller) init.signal = controller.signal
          const response = await fetch(CONSOLE_PATH, init)
          if (!response || !response.ok) throw new Error('console request failed')
          const data = await response.json()
          if (!isConsoleSnapshot(data)) throw new Error('unexpected console snapshot')
          if (disposed) return
          setSnapshot(data)
          setPhase('live')
        } catch (error) {
          if (disposed) return
          setPhase('error')
        } finally {
          if (currentController === controller) currentController = null
          inFlight = false
          if (!disposed) {
            if (wantNow && visible) {
              wantNow = false
              run()
            } else if (visible) {
              schedule(POLL_INTERVAL_MS)
            }
          }
        }
      }

      const onVisibility = () => {
        const nextVisible = !(typeof document !== 'undefined' && document.visibilityState === 'hidden')
        if (nextVisible === visible) return
        visible = nextVisible
        if (!visible) {
          clearTimer()
          wantNow = false
          return
        }
        if (inFlight) wantNow = true
        else run()
      }

      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', onVisibility)
      }
      if (visible) run()

      return () => {
        disposed = true
        clearTimer()
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', onVisibility)
        }
        if (currentController) {
          try { currentController.abort() } catch (error) { /* 已结束的请求无需处理 */ }
        }
      }
    }, [])

    // 卸载时中止仍在途的证据请求。
    useEffect(() => {
      aliveRef.current = true
      return () => {
        aliveRef.current = false
        const controllers = evidenceControllers.current
        Object.keys(controllers).forEach(key => {
          const controller = controllers[key]
          if (controller && typeof controller.abort === 'function') {
            try { controller.abort() } catch (error) { /* 已结束的请求无需处理 */ }
          }
        })
        evidenceControllers.current = {}
      }
    }, [])

    // expandedKeys 按展开先后排列，决定证据行的显示顺序；openKey 只用于判断待拉取集合是否变化。
    const expandedKeys = Object.keys(expanded)
    const openKey = expandedKeys.slice().sort().join('\u0001')
    const currentRev = snapshot ? snapshot.rev : -1

    const loadEvidence = (conversationId, rev) => {
      const stale = evidenceControllers.current[conversationId]
      if (stale && typeof stale.abort === 'function') {
        try { stale.abort() } catch (error) { /* 已结束的请求无需处理 */ }
      }
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      evidenceControllers.current[conversationId] = controller
      setEvidence(prev => Object.assign({}, prev, { [conversationId]: { rev, status: 'loading' } }))

      const settle = next => {
        if (!aliveRef.current) return
        if (controller && evidenceControllers.current[conversationId] === controller) delete evidenceControllers.current[conversationId]
        setEvidence(prev => {
          const current = prev[conversationId]
          if (!current || current.rev !== rev) return prev
          const updated = Object.assign({}, prev)
          updated[conversationId] = next
          return updated
        })
      }

      const init = { method: 'GET', cache: 'no-store', headers: { accept: 'application/json' } }
      if (controller) init.signal = controller.signal
      Promise.resolve()
        .then(() => fetch(EVIDENCE_PATH + '?id=' + encodeURIComponent(conversationId), init))
        .then(response => {
          if (!response || !response.ok) throw new Error('evidence request failed')
          return response.json()
        })
        .then(doc => {
          if (!isEvidenceDocument(doc) || doc.conversationId !== conversationId) throw new Error('unexpected evidence document')
          settle({ rev, status: 'ready', doc })
        })
        .catch(error => {
          if (error && error.name === 'AbortError') return
          settle({ rev, status: 'error' })
        })
    }

    // 按需拉取证据；同一 rev 内复用缓存（含加载中与已就绪），rev 变化后对展开中的会话重新拉取。
    useEffect(() => {
      if (!snapshot || currentRev < 0) return
      const seen = {}
      expandedKeys.forEach(key => {
        const parsed = parseEvidenceKey(key)
        const conversationId = parsed.conversationId
        if (!conversationId || seen[conversationId]) return
        seen[conversationId] = true
        const cached = evidenceRef.current[conversationId]
        if (cached && cached.rev === currentRev && (cached.status === 'loading' || cached.status === 'ready')) return
        loadEvidence(conversationId, currentRev)
      })
    }, [currentRev, openKey])

    const toggleEvidence = (conversationId, kind, id) => {
      if (!conversationId || !id) return
      const key = evidenceKey(conversationId, kind, id)
      setExpanded(prev => {
        const next = Object.assign({}, prev)
        if (next[key]) delete next[key]
        else next[key] = true
        return next
      })
    }

    // 右列完整列表的展开状态独立于证据展开；轮询刷新、断线保留数据时都不清空。
    const listKey = (conversationId, kind) => conversationId + '\u0002' + kind
    const isListOpen = (conversationId, kind) => Boolean(conversationId && openLists[listKey(conversationId, kind)])
    const toggleList = (conversationId, kind) => {
      if (!conversationId) return
      const key = listKey(conversationId, kind)
      setOpenLists(prev => {
        const next = Object.assign({}, prev)
        if (next[key]) delete next[key]
        else next[key] = true
        return next
      })
    }

    // ── 渲染 ──
    const rows = snapshot && Array.isArray(snapshot.rows) ? snapshot.rows.filter(isRecord) : []
    const header = h('header', { className: 'mg-ledger-head' },
      h('h1', { className: 'mg-ledger-title' }, TITLE),
      h('p', { className: 'mg-ledger-sub' }, SUBTITLE))

    const headRow = h('tr', null, COLUMNS.map((text, index) => h('th', {
      key: text,
      scope: 'col',
      className: index >= 1 && index <= 4 ? 'mg-ledger-th-num' : undefined,
    }, text)))

    let bodyRows
    if (!snapshot) {
      bodyRows = [h('tr', { className: 'mg-ledger-state-row', key: 'state' },
        h('td', { colSpan: 7 }, h('div', { className: 'mg-ledger-empty' }, phase === 'error' ? UNAVAILABLE_TEXT : CONNECTING_TEXT)))]
    } else if (rows.length === 0) {
      bodyRows = [h('tr', { className: 'mg-ledger-state-row', key: 'empty' },
        h('td', { colSpan: 7 }, h('div', { className: 'mg-ledger-empty' }, EMPTY_LIST_TEXT)))]
    } else {
      bodyRows = []
      rows.forEach((row, index) => {
        const conversationId = trimText(row.conversationId)
        const meta = rowMetaText(row)
        const redo = redoText(row)
        const isOpen = (kind, id) => Boolean(conversationId && trimText(id) && expanded[evidenceKey(conversationId, kind, id)])
        const rework = reworkText(row)

        const mainRow = h('tr', {
          key: 'row',
          className: 'mg-ledger-row',
          'data-conversation-id': conversationId || undefined,
          'data-running': row.running === true ? 'true' : undefined,
        },
          h('td', { className: 'mg-ledger-dialogue' },
            h('div', { className: 'mg-ledger-name' }, rowTitleText(row)),
            meta ? h('div', { className: 'mg-ledger-meta' }, meta) : null),
          h('td', { className: 'mg-ledger-metric' }, metricSpan(durationText(row))),
          h('td', { className: 'mg-ledger-metric' }, countSpan(row.problemCount)),
          h('td', { className: 'mg-ledger-metric' }, countSpan(row.pushbackCount)),
          h('td', { className: 'mg-ledger-metric' }, metricSpan(rework), redo ? h('span', { className: 'mg-ledger-redo' }, redo) : null),
          h('td', { className: 'mg-ledger-findings' },
            findingsCell('penalty', row, conversationId, isOpen, toggleEvidence, isListOpen(conversationId, 'penalty'), toggleList)),
          h('td', { className: 'mg-ledger-findings' },
            findingsCell('experience', row, conversationId, isOpen, toggleEvidence, isListOpen(conversationId, 'experience'), toggleList)))

        const evidenceRows = []
        expandedKeys.forEach(key => {
          const parsed = parseEvidenceKey(key)
          if (!conversationId || parsed.conversationId !== conversationId) return
          const source = parsed.kind === 'penalty' ? row.penaltyPoints : parsed.kind === 'experience' ? row.experiencePoints : null
          const list = Array.isArray(source) ? source : []
          const item = list.find(candidate => isRecord(candidate) && candidate.id === parsed.id)
          if (!item) return
          evidenceRows.push(h('tr', {
            key: 'evidence:' + key,
            className: 'mg-ledger-evidence-row',
            'data-evidence-for': key,
          }, h('td', { colSpan: 7 },
            evidencePanel(evidence[conversationId], item, parsed.kind))))
        })
        bodyRows.push(h(Fragment, { key: conversationId || 'row-' + index }, mainRow, evidenceRows))
      })
    }

    const tableNode = h('table', { className: 'mg-ledger-table', 'aria-label': '对话列表' },
      h('thead', null, headRow),
      h('tbody', null, bodyRows))
    const table = h('div', { className: 'mg-ledger-card' }, h('div', { className: 'mg-ledger-scroll' }, tableNode))

    const policy = policySummaryText(snapshot)
    const rule = h('p', { className: 'mg-ledger-rule' }, h('strong', null, POLICY_PREFIX), policyBody(policy))
    const status = consoleStatusLine(snapshot, phase, Date.now())
    const footer = h('footer', { className: 'mg-ledger-foot', 'data-phase': phase, 'data-rev': snapshot ? String(snapshot.rev) : undefined },
      h('span', { className: 'mg-ledger-status' }, status))

    return h('div', { className: 'mg-console' },
      h('style', null, css),
      h('div', { className: 'mg-shell mg-ledger-shell' }, header, h('main', { className: 'mg-main' }, table, rule), footer))
  }
}
