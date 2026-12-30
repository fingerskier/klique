const NODE_STYLES = {
  'project-active': { label: 'Active project', color: '#6366f1', shape: 'hex', radius: 26 },
  'project-paused': { label: 'Paused project', color: '#d97706', shape: 'hex', radius: 24 },
  'project-peer': { label: 'Synced peer project', color: '#14b8a6', shape: 'hex', radius: 24 },
  'entity-package': { label: 'Package entity', color: '#f59e0b', shape: 'diamond', radius: 15 },
  'entity-symbol': { label: 'Symbol entity', color: '#a855f7', shape: 'hex', radius: 12 },
  'file-code': { label: 'Source code', color: '#38bdf8', shape: 'circle', radius: 9 },
  'file-doc': { label: 'Documentation', color: '#10b981', shape: 'rect', radius: 10 },
  'file-manifest': { label: 'Manifest', color: '#fb923c', shape: 'rect', radius: 11 },
  'file-other': { label: 'Other source', color: '#94a3b8', shape: 'circle', radius: 7 },
  'artifact-dependency': { label: 'Dependency copy', color: '#64748b', shape: 'circle', radius: 6 },
  'artifact-generated': { label: 'Generated build', color: '#475569', shape: 'circle', radius: 6 },
  'package-ref': { label: 'Package ref', color: '#eab308', shape: 'diamond', radius: 9 },
  topic: { label: 'Topic / Heading', color: '#34d399', shape: 'rect', radius: 8 },
  name: { label: 'Symbol name', color: '#c084fc', shape: 'circle', radius: 7 },
  other: { label: 'Other node', color: '#94a3b8', shape: 'circle', radius: 7 },
}

const EDGE_COLORS = {
  defines_entity: '#818cf8',
  part_of: '#818cf8',
  uses_package: '#fbbf24',
  uses_entity: '#f59e0b',
  implements: '#c084fc',
  extends: '#a855f7',
  documents: '#34d399',
  related_to: '#22d3ee',
  installed_copy: '#64748b',
  imports: '#64748b',
  links: '#38bdf8',
  provides: '#fb923c',
  depends: '#94a3b8',
}

const state = {
  level: 'projects', // 'projects' | 'project'
  projectKey: null,
  status: null,
  nodes: [],
  edges: [],
  nodeMap: new Map(),
  hiddenTypes: new Set(),
  includeInferred: true,
  minConfidence: 0,
  includeArtifacts: false,
  limit: 180,
  selectedNode: null,
  selectedEdge: null,
  hoveredNode: null,
  hoveredEdge: null,
  highlightIds: new Set(),
  camera: { x: 0, y: 0, scale: 1 },
  alpha: 0,
  draggingNode: null,
  panning: false,
  dragMoved: false,
  pointerStart: { x: 0, y: 0 },
  cameraStart: { x: 0, y: 0 },
  zoomDrillCooldown: 0,
}

const $ = (id) => document.getElementById(id)
const canvas = $('graphCanvas')
const ctx = canvas.getContext('2d')

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw Error(data.error || `HTTP ${res.status}`)
  return data
}

let toastTimer
function toast(msg) {
  const el = $('toast')
  el.textContent = msg
  el.classList.remove('hidden')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3000)
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function nodeStyle(n) {
  const base = NODE_STYLES[n.nodeType] || NODE_STYLES.other
  let r = base.radius
  if (state.level === 'projects') {
    r = Math.min(40, Math.max(20, 18 + Math.log10((n.files || 1) + 10) * 6))
  } else {
    r = Math.min(base.radius + 8, base.radius + Math.sqrt(n.degree || 0) * 1.4)
  }
  return { ...base, r }
}

function edgeColor(e) {
  return EDGE_COLORS[e.rel] || (e.origin === 'inferred' ? '#818cf8' : '#64748b')
}

function visibleNodes() {
  return state.nodes.filter((n) => !state.hiddenTypes.has(n.nodeType))
}

function visibleEdges() {
  const vis = new Set(visibleNodes().map((n) => n.id))
  return state.edges.filter((e) => vis.has(e.src) && vis.has(e.dst))
}

function resizeCanvas() {
  const rect = canvas.parentElement.getBoundingClientRect()
  const dpr = window.devicePixelRatio || 1
  canvas.width = Math.max(1, Math.floor(rect.width * dpr))
  canvas.height = Math.max(1, Math.floor(rect.height * dpr))
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
}

function screenToWorld(sx, sy) {
  const rect = canvas.getBoundingClientRect()
  return {
    x: (sx - rect.width / 2 - state.camera.x) / state.camera.scale,
    y: (sy - rect.height / 2 - state.camera.y) / state.camera.scale,
  }
}

function fitToView() {
  const nodes = visibleNodes()
  const rect = canvas.getBoundingClientRect()
  if (!nodes.length || !rect.width || !rect.height) {
    state.camera = { x: 0, y: 0, scale: 1 }
    return
  }
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity
  for (const n of nodes) {
    const { r } = nodeStyle(n)
    minX = Math.min(minX, n.x - r - 40)
    maxX = Math.max(maxX, n.x + r + 40)
    minY = Math.min(minY, n.y - r - 40)
    maxY = Math.max(maxY, n.y + r + 40)
  }
  const w = Math.max(120, maxX - minX)
  const h = Math.max(120, maxY - minY)
  const scale = Math.min(
    1.6,
    Math.max(0.25, Math.min((rect.width - 80) / w, (rect.height - 80) / h)),
  )
  const cx = (minX + maxX) / 2
  const cy = (minY + maxY) / 2
  state.camera = { x: -cx * scale, y: -cy * scale, scale }
}

function initLayout(nodes) {
  const count = nodes.length || 1
  const spread = state.level === 'projects' ? Math.max(140, count * 28) : Math.max(160, Math.sqrt(count) * 52)
  nodes.forEach((n, i) => {
    if (typeof n.x === 'number' && typeof n.y === 'number') return
    const angle = (i / count) * Math.PI * 2
    const ring =
      state.level === 'projects'
        ? spread
        : n.nodeType.startsWith('entity-')
          ? spread * 0.45
          : n.external
            ? spread * 1.15
            : spread * (0.65 + (i % 5) * 0.1)
    n.x = Math.cos(angle) * ring
    n.y = Math.sin(angle) * ring
    n.vx = 0
    n.vy = 0
  })
  state.alpha = 1
}

function stepPhysics() {
  if (state.alpha < 0.008) return
  const nodes = visibleNodes()
  const edges = visibleEdges()
  const nLen = nodes.length
  if (!nLen) return

  const repulsion = state.level === 'projects' ? 14000 : nLen > 120 ? 1800 : 2800
  const linkDist = state.level === 'projects' ? 190 : 88
  const gravity = state.level === 'projects' ? 0.018 : 0.024

  // Repulsion (pairwise; capped smoothly for <=500 nodes)
  for (let i = 0; i < nLen; i++) {
    const a = nodes[i]
    for (let j = i + 1; j < nLen; j++) {
      const b = nodes[j]
      let dx = b.x - a.x
      let dy = b.y - a.y
      let d2 = dx * dx + dy * dy + 0.01
      if (d2 > 220000) continue
      const d = Math.sqrt(d2)
      const f = (repulsion / d2) * state.alpha
      const fx = (dx / d) * f
      const fy = (dy / d) * f
      a.vx -= fx
      a.vy -= fy
      b.vx += fx
      b.vy += fy
    }
  }

  // Spring attraction along edges
  for (const e of edges) {
    const a = state.nodeMap.get(e.src)
    const b = state.nodeMap.get(e.dst)
    if (!a || !b) continue
    const dx = b.x - a.x
    const dy = b.y - a.y
    const d = Math.sqrt(dx * dx + dy * dy) || 1
    const target = e.rel === 'part_of' || e.rel === 'defines_entity' ? linkDist * 0.72 : linkDist
    const f = ((d - target) * 0.045) * state.alpha
    const fx = (dx / d) * f
    const fy = (dy / d) * f
    a.vx += fx
    a.vy += fy
    b.vx -= fx
    b.vy -= fy
  }

  // Center gravity + integrate
  for (const n of nodes) {
    if (n === state.draggingNode) {
      n.vx = 0
      n.vy = 0
      continue
    }
    n.vx -= n.x * gravity * state.alpha
    n.vy -= n.y * gravity * state.alpha
    n.vx *= 0.78
    n.vy *= 0.78
    n.x += Math.max(-28, Math.min(28, n.vx))
    n.y += Math.max(-28, Math.min(28, n.vy))
  }

  state.alpha *= 0.965
}

function drawShape(shape, x, y, r) {
  ctx.beginPath()
  if (shape === 'circle') {
    ctx.arc(x, y, r, 0, Math.PI * 2)
  } else if (shape === 'diamond') {
    ctx.moveTo(x, y - r * 1.15)
    ctx.lineTo(x + r * 1.15, y)
    ctx.lineTo(x, y + r * 1.15)
    ctx.lineTo(x - r * 1.15, y)
    ctx.closePath()
  } else if (shape === 'hex') {
    for (let i = 0; i < 6; i++) {
      const a = (Math.PI / 3) * i - Math.PI / 6
      const px = x + Math.cos(a) * r
      const py = y + Math.sin(a) * r
      if (i === 0) ctx.moveTo(px, py)
      else ctx.lineTo(px, py)
    }
    ctx.closePath()
  } else {
    const s = r * 0.92
    ctx.roundRect(x - s, y - s, s * 2, s * 2, 3)
  }
}

function edgeControlPoint(a, b, idxOffset = 0) {
  const mx = (a.x + b.x) / 2
  const my = (a.y + b.y) / 2
  const dx = b.x - a.x
  const dy = b.y - a.y
  const len = Math.sqrt(dx * dx + dy * dy) || 1
  const curve = (idxOffset === 0 ? 18 : idxOffset * 26) * Math.min(1, len / 120)
  return { cx: mx - (dy / len) * curve, cy: my + (dx / len) * curve }
}

function render() {
  stepPhysics()

  const rect = canvas.getBoundingClientRect()
  ctx.clearRect(0, 0, rect.width, rect.height)
  ctx.save()
  ctx.translate(rect.width / 2 + state.camera.x, rect.height / 2 + state.camera.y)
  ctx.scale(state.camera.scale, state.camera.scale)

  const nodes = visibleNodes()
  const edges = visibleEdges()
  const activeId = state.hoveredNode?.id || state.selectedNode?.id
  const connected = new Set()
  if (activeId) {
    connected.add(activeId)
    for (const e of edges) {
      if (e.src === activeId) connected.add(e.dst)
      if (e.dst === activeId) connected.add(e.src)
    }
  }

  // Pairwise offset for parallel edges
  const pairCount = new Map()
  for (const e of edges) {
    const k = e.src < e.dst ? `${e.src}\0${e.dst}` : `${e.dst}\0${e.src}`
    pairCount.set(k, (pairCount.get(k) || 0) + 1)
  }
  const pairSeen = new Map()

  for (const e of edges) {
    const a = state.nodeMap.get(e.src)
    const b = state.nodeMap.get(e.dst)
    if (!a || !b) continue
    const k = e.src < e.dst ? `${e.src}\0${e.dst}` : `${e.dst}\0${e.src}`
    const total = pairCount.get(k)
    const idx = pairSeen.get(k) || 0
    pairSeen.set(k, idx + 1)
    const offset = total === 1 ? 0 : idx - (total - 1) / 2
    const { cx, cy } = edgeControlPoint(a, b, offset)
    e._ctrl = { cx, cy }

    const isSelected = state.selectedEdge === e || state.hoveredEdge === e
    const isConnected = !activeId || e.src === activeId || e.dst === activeId
    const conf = e.origin === 'inferred' ? (e.confidence ?? 0.8) : 1
    ctx.save()
    ctx.globalAlpha = isSelected ? 1 : isConnected ? 0.35 + conf * 0.5 : 0.1
    ctx.strokeStyle = isSelected ? '#f8fafc' : edgeColor(e)
    ctx.lineWidth = isSelected
      ? 2.8
      : state.level === 'projects'
        ? Math.min(5, 1.4 + Math.log2((e.count || 1) + 1))
        : e.origin === 'inferred'
          ? 1.1 + conf * 1.1
          : 1.1
    if (e.origin === 'inferred') ctx.setLineDash([6, 4])

    ctx.beginPath()
    ctx.moveTo(a.x, a.y)
    ctx.quadraticCurveTo(cx, cy, b.x, b.y)
    ctx.stroke()

    // Arrowhead near target
    const br = nodeStyle(b).r + 4
    const tx = b.x - cx
    const ty = b.y - cy
    const tlen = Math.sqrt(tx * tx + ty * ty) || 1
    const ax = b.x - (tx / tlen) * br
    const ay = b.y - (ty / tlen) * br
    const angle = Math.atan2(ty, tx)
    ctx.setLineDash([])
    ctx.fillStyle = ctx.strokeStyle
    ctx.beginPath()
    ctx.moveTo(ax, ay)
    ctx.lineTo(ax - Math.cos(angle - 0.4) * 7, ay - Math.sin(angle - 0.4) * 7)
    ctx.lineTo(ax - Math.cos(angle + 0.4) * 7, ay - Math.sin(angle + 0.4) * 7)
    ctx.closePath()
    ctx.fill()

    // Edge label on project overview or when highlighted
    if (
      (state.level === 'projects' && state.camera.scale > 0.55) ||
      isSelected ||
      (activeId && isConnected && state.camera.scale > 0.9)
    ) {
      const lx = 0.25 * a.x + 0.5 * cx + 0.25 * b.x
      const ly = 0.25 * a.y + 0.5 * cy + 0.25 * b.y
      const label = e.count > 1 ? `${e.rel} ×${e.count}` : e.rel
      ctx.font = '10px ui-monospace, monospace'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      const tw = ctx.measureText(label).width + 8
      ctx.fillStyle = 'rgba(11, 15, 23, 0.85)'
      ctx.fillRect(lx - tw / 2, ly - 7, tw, 14)
      ctx.fillStyle = isSelected ? '#fff' : edgeColor(e)
      ctx.fillText(label, lx, ly)
    }
    ctx.restore()
  }

  // Nodes
  for (const n of nodes) {
    const st = nodeStyle(n)
    const isSel = state.selectedNode?.id === n.id
    const isHov = state.hoveredNode?.id === n.id
    const isHi = state.highlightIds.has(n.id)
    const isDim = activeId && !connected.has(n.id) && !isHi

    ctx.save()
    ctx.globalAlpha = isDim ? 0.22 : 1

    if (n.external) {
      ctx.beginPath()
      ctx.setLineDash([4, 3])
      ctx.strokeStyle = '#f472b6'
      ctx.lineWidth = 1.6
      ctx.arc(n.x, n.y, st.r + 5, 0, Math.PI * 2)
      ctx.stroke()
      ctx.setLineDash([])
    }

    if (isSel || isHov || isHi) {
      ctx.beginPath()
      ctx.arc(n.x, n.y, st.r + 6, 0, Math.PI * 2)
      ctx.fillStyle = isHi ? 'rgba(245, 158, 11, 0.28)' : 'rgba(99, 102, 241, 0.28)'
      ctx.fill()
    }

    drawShape(st.shape, n.x, n.y, st.r)
    ctx.fillStyle = st.color
    ctx.fill()
    ctx.lineWidth = isSel || isHov ? 2.4 : 1.2
    ctx.strokeStyle = isSel || isHov ? '#f8fafc' : 'rgba(15, 23, 42, 0.85)'
    ctx.stroke()

    // Labels
    const showLabel =
      state.level === 'projects' ||
      isSel ||
      isHov ||
      isHi ||
      n.nodeType.startsWith('entity-') ||
      state.camera.scale >= 0.85 ||
      (state.camera.scale >= 0.55 && n.degree >= 2)
    if (showLabel) {
      ctx.font =
        state.level === 'projects'
          ? '600 12px system-ui, sans-serif'
          : n.nodeType.startsWith('entity-')
            ? '600 11px ui-monospace, monospace'
            : '10px ui-monospace, monospace'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'top'
      const text = n.label.length > 32 ? '…' + n.label.slice(-30) : n.label
      ctx.fillStyle = '#e2e8f0'
      ctx.fillText(text, n.x, n.y + st.r + 5)

      if (state.level === 'projects') {
        ctx.font = '10px ui-monospace, monospace'
        ctx.fillStyle = '#94a3b8'
        const sub = `${n.sourceFiles || 0} src · ${n.entities || 0} ent`
        ctx.fillText(sub, n.x, n.y + st.r + 20)
      }
    }
    ctx.restore()
  }

  ctx.restore()
  requestAnimationFrame(render)
}

function hitTestNode(wx, wy) {
  const nodes = visibleNodes()
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i]
    const r = nodeStyle(n).r + 5
    const dx = wx - n.x
    const dy = wy - n.y
    if (dx * dx + dy * dy <= r * r) return n
  }
  return null
}

function hitTestEdge(wx, wy) {
  const threshold = 9 / state.camera.scale
  for (const e of visibleEdges()) {
    const a = state.nodeMap.get(e.src)
    const b = state.nodeMap.get(e.dst)
    if (!a || !b || !e._ctrl) continue
    const { cx, cy } = e._ctrl
    for (let t = 0.1; t <= 0.9; t += 0.1) {
      const mt = 1 - t
      const px = mt * mt * a.x + 2 * mt * t * cx + t * t * b.x
      const py = mt * mt * a.y + 2 * mt * t * cy + t * t * b.y
      const dx = wx - px
      const dy = wy - py
      if (dx * dx + dy * dy <= threshold * threshold) return e
    }
  }
  return null
}

function renderBreadcrumb() {
  const nav = $('breadcrumb')
  const parts = [
    `<button class="crumb ${state.level === 'projects' ? 'active' : ''}" data-crumb="projects">All Projects</button>`,
  ]
  if (state.level === 'project' && state.projectKey) {
    parts.push('<span class="crumb-sep">›</span>')
    parts.push(
      `<button class="crumb active">${escapeHtml(state.projectKey)}</button>`,
    )
  }
  nav.innerHTML = parts.join('')
  nav.querySelector('[data-crumb="projects"]').onclick = () => loadProjectsView()
  $('backToProjectsBtn').classList.toggle('hidden', state.level !== 'project')
  $('artifactsRow').classList.toggle('hidden', state.level !== 'project')
  $('limitRow').classList.toggle('hidden', state.level !== 'project')
}

function renderLegend() {
  const counts = new Map()
  for (const n of state.nodes)
    counts.set(n.nodeType, (counts.get(n.nodeType) || 0) + 1)

  const keys =
    state.level === 'projects'
      ? ['project-active', 'project-paused', 'project-peer']
      : [
          'entity-package',
          'entity-symbol',
          'file-code',
          'file-doc',
          'file-manifest',
          'file-other',
          'artifact-dependency',
          'artifact-generated',
          'package-ref',
          'topic',
          'name',
        ].filter((k) => counts.has(k) || k.startsWith('entity-') || k.startsWith('file-'))

  const items = keys.map((k) => {
    const st = NODE_STYLES[k]
    const c = counts.get(k) || 0
    const dim = state.hiddenTypes.has(k) ? 'dimmed' : ''
    const shapeCls = st.shape === 'circle' ? 'circle' : st.shape === 'diamond' ? 'diamond' : ''
    return `<div class="legend-item ${dim}" data-type="${k}">
      <div class="legend-left">
        <span class="swatch ${shapeCls}" style="background:${st.color}"></span>
        <span>${st.label}</span>
      </div>
      <span class="count-badge">${c}</span>
    </div>`
  })

  items.push('<div class="legend-divider"></div>')
  items.push(
    `<div class="legend-item"><div class="legend-left"><span class="swatch line" style="background:#64748b"></span><span>Extracted fact</span></div></div>`,
  )
  items.push(
    `<div class="legend-item"><div class="legend-left"><span class="swatch dashed" style="border-color:#c084fc"></span><span>Inferred (implements / extends)</span></div></div>`,
  )
  items.push(
    `<div class="legend-item"><div class="legend-left"><span class="swatch dashed" style="border-color:#fbbf24"></span><span>Inferred (uses package / symbol)</span></div></div>`,
  )
  items.push(
    `<div class="legend-item"><div class="legend-left"><span class="swatch dashed" style="border-color:#34d399"></span><span>Inferred (documents)</span></div></div>`,
  )
  items.push(
    `<div class="legend-item"><div class="legend-left"><span class="swatch dashed" style="border-color:#22d3ee"></span><span>Inferred (related_to)</span></div></div>`,
  )

  const el = $('legend')
  el.innerHTML = items.join('')
  el.querySelectorAll('[data-type]').forEach((row) => {
    row.onclick = () => {
      const t = row.dataset.type
      if (state.hiddenTypes.has(t)) state.hiddenTypes.delete(t)
      else state.hiddenTypes.add(t)
      renderLegend()
    }
  })
}

function renderProjectsSidebar() {
  const roots = state.status?.detailedRoots || []
  $('projectCount').textContent = String(roots.length)
  const list = $('projectList')
  if (!roots.length) {
    list.innerHTML =
      '<p class="muted">No projects registered yet. Click <b>+ Add Project</b> to start.</p>'
    return
  }
  list.innerHTML = roots
    .map((r) => {
      const dotCls = r.isPeer ? 'peer' : r.active ? 'on' : 'paused'
      const activeView =
        state.level === 'project' && state.projectKey === r.project
          ? 'active-view'
          : ''
      const actions = r.isPeer
        ? `<button class="btn btn-sm" data-open="${escapeHtml(r.project)}">Explore</button>`
        : `<button class="btn btn-sm" data-open="${escapeHtml(r.project)}">Explore</button>
           <button class="btn btn-sm" data-toggle="${escapeHtml(r.id)}" data-active="${r.active ? '1' : '0'}">${r.active ? 'Pause' : 'Resume'}</button>
           <button class="btn btn-sm" data-refresh="${escapeHtml(r.id)}" title="Refresh git name">↻</button>
           <button class="btn btn-sm btn-danger" data-delete="${escapeHtml(r.id)}" data-label="${escapeHtml(r.project)}">Remove</button>`
      return `<div class="project-card ${activeView}" data-card="${escapeHtml(r.project)}">
        <div class="project-card-top">
          <div style="display:flex;align-items:center;gap:6px;min-width:0">
            <span class="status-dot ${dotCls}"></span>
            <span class="project-name" title="${escapeHtml(r.path || r.id)}">${escapeHtml(r.project)}</span>
          </div>
          <span class="mono muted">${r.sourceFiles}</span>
        </div>
        <div class="project-meta">
          <span class="truncate">${escapeHtml(r.path || 'synced peer')}</span>
          <span>${r.files} total</span>
        </div>
        <div class="project-actions">${actions}</div>
      </div>`
    })
    .join('')

  list.querySelectorAll('[data-open]').forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation()
      loadProjectView(btn.dataset.open)
    }
  })
  list.querySelectorAll('[data-toggle]').forEach((btn) => {
    btn.onclick = async (ev) => {
      ev.stopPropagation()
      const next = btn.dataset.active !== '1'
      try {
        await api(`/api/roots/${encodeURIComponent(btn.dataset.toggle)}`, {
          method: 'PATCH',
          body: JSON.stringify({ active: next }),
        })
        toast(next ? 'Resumed root' : 'Paused root')
        await refreshAll()
      } catch (e) {
        toast('Error: ' + e.message)
      }
    }
  })
  list.querySelectorAll('[data-refresh]').forEach((btn) => {
    btn.onclick = async (ev) => {
      ev.stopPropagation()
      try {
        await api(`/api/roots/${encodeURIComponent(btn.dataset.refresh)}`, {
          method: 'PATCH',
          body: JSON.stringify({ refresh: true }),
        })
        toast('Refreshed project name')
        await refreshAll()
      } catch (e) {
        toast('Error: ' + e.message)
      }
    }
  })
  list.querySelectorAll('[data-delete]').forEach((btn) => {
    btn.onclick = async (ev) => {
      ev.stopPropagation()
      const label = btn.dataset.label
      if (!confirm(`Remove root "${label}" and purge its indexed files?`)) return
      try {
        await api(`/api/roots/${encodeURIComponent(btn.dataset.delete)}`, {
          method: 'DELETE',
        })
        toast(`Removed ${label}`)
        if (state.level === 'project' && state.projectKey === label)
          await loadProjectsView()
        else await refreshAll()
      } catch (e) {
        toast('Error: ' + e.message)
      }
    }
  })
  list.querySelectorAll('[data-card]').forEach((card) => {
    card.onclick = () => {
      const key = card.dataset.card
      if (state.level === 'projects') {
        const node = state.nodeMap.get('project:' + key)
        if (node) {
          selectNode(node)
          centerOn(node)
        }
      } else if (state.projectKey !== key) {
        loadProjectView(key)
      }
    }
  })
}

function centerOn(node) {
  state.camera.x = -node.x * state.camera.scale
  state.camera.y = -node.y * state.camera.scale
}

function renderInspector() {
  const title = $('inspectorTitle')
  const body = $('inspectorBody')

  if (state.selectedEdge) {
    const e = state.selectedEdge
    title.textContent = e.origin === 'inferred' ? 'Inferred Edge' : 'Extracted Edge'
    const evidenceHtml = (e.evidence || [])
      .map(
        (ev) => `<div class="evidence-item">
          <div class="mono">${escapeHtml(ev.file)}${ev.line ? ':' + ev.line : ''}</div>
          <div class="muted">${escapeHtml(ev.reason)}</div>
        </div>`,
      )
      .join('')
    const samplesHtml = (e.samples || [])
      .map(
        (s) => `<div class="evidence-item">
          <div class="mono">${escapeHtml(s.src)} → ${escapeHtml(s.dst)}</div>
          <div class="muted">${escapeHtml(s.rel)}${s.confidence ? ' · conf ' + s.confidence : ''}${s.method ? ' · ' + s.method : ''}</div>
        </div>`,
      )
      .join('')
    body.innerHTML = `
      <div class="badge-row">
        <span class="tag" style="border-color:${edgeColor(e)};color:${edgeColor(e)}">${escapeHtml(e.rel)}</span>
        <span class="tag">${escapeHtml(e.origin)}</span>
        ${e.confidence !== undefined ? `<span class="tag">conf ${e.confidence}</span>` : ''}
        ${e.count ? `<span class="tag">${e.count} links</span>` : ''}
      </div>
      <div class="kv-list">
        <span class="kv-k">Source</span><span class="kv-v mono">${escapeHtml(e.srcProject || e.src)}</span>
        <span class="kv-k">Target</span><span class="kv-v mono">${escapeHtml(e.dstProject || e.dst)}</span>
        ${e.method ? `<span class="kv-k">Method</span><span class="kv-v mono">${escapeHtml(e.method)} (v${escapeHtml(e.version || '1')})</span>` : ''}
        ${e.line ? `<span class="kv-k">Line</span><span class="kv-v mono">${e.line}</span>` : ''}
      </div>
      ${evidenceHtml ? `<div><div class="edge-group-title">Traceable Evidence</div>${evidenceHtml}</div>` : ''}
      ${samplesHtml ? `<div><div class="edge-group-title">Cross-Project Samples</div>${samplesHtml}</div>` : ''}
    `
    return
  }

  if (state.selectedNode) {
    const n = state.selectedNode
    const st = nodeStyle(n)
    title.textContent = st.label

    if (state.level === 'projects') {
      const related = visibleEdges().filter((e) => e.src === n.id || e.dst === n.id)
      const rootsHtml = (n.roots || [])
        .map(
          (r) => `<div class="edge-card">
            <div class="mono truncate">${escapeHtml(r.path || 'synced peer')}</div>
            <div class="muted">${r.sourceFiles} source · ${r.files} total · ${r.isPeer ? 'peer' : r.active ? 'active' : 'paused'}</div>
          </div>`,
        )
        .join('')
      const linksHtml = related
        .map(
          (e, i) => `<div class="edge-card" data-edge-idx="${i}">
            <div><b style="color:${edgeColor(e)}">${escapeHtml(e.rel)}</b> (${e.count})</div>
            <div class="mono muted">${escapeHtml(e.srcProject)} → ${escapeHtml(e.dstProject)}</div>
          </div>`,
        )
        .join('')
      body.innerHTML = `
        <div class="badge-row">
          <span class="tag" style="border-color:${st.color};color:${st.color}">${st.label}</span>
          <span class="tag">${n.entities} entities</span>
          <span class="tag">${n.sourceFiles} source files</span>
        </div>
        <div class="kv-list">
          <span class="kv-k">Project</span><span class="kv-v mono">${escapeHtml(n.label)}</span>
          <span class="kv-k">Total files</span><span class="kv-v">${n.files} (${n.depFiles} deps, ${n.genFiles} build)</span>
        </div>
        <div>
          <button class="btn btn-primary" id="inspectZoomBtn">Zoom into Entity Graph →</button>
        </div>
        <div><div class="edge-group-title">Checkouts (${n.roots.length})</div>${rootsHtml}</div>
        ${linksHtml ? `<div><div class="edge-group-title">Cross-Project Links (${related.length})</div>${linksHtml}</div>` : '<p class="muted">No cross-project links under current filters.</p>'}
      `
      $('inspectZoomBtn').onclick = () => loadProjectView(n.key)
      body.querySelectorAll('[data-edge-idx]').forEach((el) => {
        el.onclick = () => selectEdge(related[Number(el.dataset.edgeIdx)])
      })
      return
    }

    // Level 2 node inspector
    const inc = state.edges.filter((e) => e.dst === n.id)
    const out = state.edges.filter((e) => e.src === n.id)
    const renderEdgeList = (list, dir) =>
      list
        .slice(0, 40)
        .map((e, i) => {
          const otherId = dir === 'out' ? e.dst : e.src
          const other = state.nodeMap.get(otherId)
          return `<div class="edge-card" data-dir="${dir}" data-idx="${i}">
            <div style="display:flex;justify-content:space-between;gap:6px">
              <b style="color:${edgeColor(e)}">${escapeHtml(e.rel)}</b>
              <span class="mono muted">${e.origin === 'inferred' ? `inf ${e.confidence}` : 'ext'}</span>
            </div>
            <div class="mono truncate">${escapeHtml(other?.label || otherId)}</div>
          </div>`
        })
        .join('')

    body.innerHTML = `
      <div class="badge-row">
        <span class="tag" style="border-color:${st.color};color:${st.color}">${st.label}</span>
        ${n.role ? `<span class="tag">role: ${escapeHtml(n.role)}</span>` : ''}
        ${n.external ? `<span class="tag" style="border-color:#f472b6;color:#f472b6">external</span>` : ''}
        ${n.version ? `<span class="tag">v${escapeHtml(n.version)}</span>` : ''}
      </div>
      <div class="kv-list">
        <span class="kv-k">ID</span><span class="kv-v mono">${escapeHtml(n.id)}</span>
        ${n.project ? `<span class="kv-k">Project</span><span class="kv-v mono">${escapeHtml(n.project)}</span>` : ''}
        ${n.path ? `<span class="kv-k">Path</span><span class="kv-v mono">${escapeHtml(n.path)}</span>` : ''}
        ${n.canonicalFile ? `<span class="kv-k">Defined in</span><span class="kv-v mono">${escapeHtml(n.canonicalFile)}</span>` : ''}
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap">
        <button class="btn btn-primary btn-sm" id="expandNeighborsBtn">Expand +1 Hop</button>
        ${n.external && n.project ? `<button class="btn btn-sm" id="jumpProjectBtn">Open ${escapeHtml(n.project)} →</button>` : ''}
      </div>
      ${out.length ? `<div><div class="edge-group-title">Outgoing (${out.length})</div>${renderEdgeList(out, 'out')}</div>` : ''}
      ${inc.length ? `<div><div class="edge-group-title">Incoming (${inc.length})</div>${renderEdgeList(inc, 'in')}</div>` : ''}
    `
    $('expandNeighborsBtn').onclick = () => expandNode(n.id)
    const jumpBtn = $('jumpProjectBtn')
    if (jumpBtn) jumpBtn.onclick = () => loadProjectView(n.project)
    body.querySelectorAll('[data-dir]').forEach((el) => {
      el.onclick = () => {
        const list = el.dataset.dir === 'out' ? out : inc
        selectEdge(list[Number(el.dataset.idx)])
      }
    })
    return
  }

  title.textContent = 'Inspector'
  body.innerHTML =
    '<p class="muted">Click any project, entity, file, or edge to inspect classifications, relationships, and traceable evidence.</p>'
}

function selectNode(node) {
  state.selectedNode = node
  state.selectedEdge = null
  renderInspector()
}

function selectEdge(edge) {
  state.selectedEdge = edge
  state.selectedNode = null
  renderInspector()
}

async function expandNode(id) {
  try {
    const q = new URLSearchParams({
      id,
      includeInferred: state.includeInferred ? '1' : '0',
      minConfidence: String(state.minConfidence),
    })
    const data = await api('/api/neighbors?' + q)
    const anchor = state.nodeMap.get(id) || { x: 0, y: 0 }
    let added = 0
    data.nodes.forEach((n, i) => {
      if (!state.nodeMap.has(n.id)) {
        const a = (i / Math.max(1, data.nodes.length)) * Math.PI * 2
        const copy = {
          ...n,
          external: state.level === 'project' && n.project && n.project !== state.projectKey,
          x: anchor.x + Math.cos(a) * 90,
          y: anchor.y + Math.sin(a) * 90,
          vx: 0,
          vy: 0,
          degree: 1,
        }
        state.nodes.push(copy)
        state.nodeMap.set(copy.id, copy)
        added++
      }
    })
    const existingKeys = new Set(
      state.edges.map((e) => `${e.src}\0${e.rel}\0${e.dst}\0${e.origin}\0${e.method || ''}`),
    )
    for (const e of data.edges) {
      const k = `${e.src}\0${e.rel}\0${e.dst}\0${e.origin}\0${e.method || ''}`
      if (!existingKeys.has(k) && state.nodeMap.has(e.src) && state.nodeMap.has(e.dst)) {
        existingKeys.add(k)
        state.edges.push(e)
      }
    }
    state.alpha = Math.max(state.alpha, 0.45)
    renderLegend()
    renderInspector()
    toast(added ? `Expanded +${added} nodes` : 'All 1-hop neighbors already visible')
  } catch (e) {
    toast('Expand failed: ' + e.message)
  }
}

async function loadStatus() {
  state.status = await api('/api/status')
  $('modelPill').textContent = state.status.model || 'hash-v1'
  const w = state.status.watcher || 'stopped'
  const wp = $('watcherPill')
  wp.textContent = w.startsWith('idle') ? 'watcher: idle' : `watcher: ${w}`
  wp.classList.toggle('ok', w.startsWith('idle') || w.startsWith('scanning') || w.startsWith('inferring'))
  renderProjectsSidebar()
}

async function loadProjectsView() {
  state.level = 'projects'
  state.projectKey = null
  state.selectedNode = null
  state.selectedEdge = null
  state.highlightIds.clear()
  state.hiddenTypes.clear()
  const q = new URLSearchParams({
    includeInferred: state.includeInferred ? '1' : '0',
    minConfidence: String(state.minConfidence),
  })
  const data = await api('/api/graph/projects?' + q)
  state.nodes = data.nodes
  state.edges = data.edges
  state.nodeMap = new Map(state.nodes.map((n) => [n.id, n]))
  initLayout(state.nodes)
  renderBreadcrumb()
  renderProjectsSidebar()
  renderLegend()
  renderInspector()
  $('graphStats').textContent = `${data.summary.projects} projects · ${data.summary.crossProjectEdges} cross-project links`
  $('graphHint').textContent = 'Double-click or scroll-zoom into a project to explore entities'
  setTimeout(fitToView, 60)
}

async function loadProjectView(key, focusNodeId = null) {
  state.level = 'project'
  state.projectKey = key
  state.selectedNode = null
  state.selectedEdge = null
  state.highlightIds.clear()
  state.hiddenTypes.clear()
  const q = new URLSearchParams({
    includeInferred: state.includeInferred ? '1' : '0',
    minConfidence: String(state.minConfidence),
    includeArtifacts: state.includeArtifacts ? '1' : '0',
    limit: String(state.limit),
  })
  const data = await api(`/api/graph/project/${encodeURIComponent(key)}?` + q)
  state.nodes = data.nodes
  state.edges = data.edges
  state.nodeMap = new Map(state.nodes.map((n) => [n.id, n]))
  initLayout(state.nodes)
  renderBreadcrumb()
  renderProjectsSidebar()
  renderLegend()
  const s = data.summary
  $('graphStats').textContent =
    `${data.project.label} · ${s.shownNodes} nodes (${s.entities} entities, ${s.sourceFiles} src files${s.truncated ? ', capped' : ''}) · ${s.shownEdges} edges`
  $('graphHint').textContent = 'Scroll-zoom out or press Esc to return to All Projects'
  if (focusNodeId && state.nodeMap.has(focusNodeId)) {
    const n = state.nodeMap.get(focusNodeId)
    state.highlightIds.add(focusNodeId)
    selectNode(n)
  } else {
    renderInspector()
  }
  setTimeout(fitToView, 60)
}

async function refreshAll() {
  await loadStatus()
  if (state.level === 'project' && state.projectKey) {
    try {
      await loadProjectView(state.projectKey)
      return
    } catch {}
  }
  await loadProjectsView()
}

// Canvas mouse/wheel interactions
canvas.addEventListener('pointerdown', (ev) => {
  const rect = canvas.getBoundingClientRect()
  const sx = ev.clientX - rect.left
  const sy = ev.clientY - rect.top
  const w = screenToWorld(sx, sy)
  const hit = hitTestNode(w.x, w.y)
  state.pointerStart = { x: ev.clientX, y: ev.clientY }
  state.cameraStart = { x: state.camera.x, y: state.camera.y }
  state.dragMoved = false
  if (hit) {
    state.draggingNode = hit
    state.alpha = Math.max(state.alpha, 0.3)
  } else {
    state.panning = true
  }
  canvas.classList.add('dragging')
  canvas.setPointerCapture(ev.pointerId)
})

canvas.addEventListener('pointermove', (ev) => {
  const rect = canvas.getBoundingClientRect()
  const sx = ev.clientX - rect.left
  const sy = ev.clientY - rect.top
  const w = screenToWorld(sx, sy)

  if (state.draggingNode || state.panning) {
    const dx = ev.clientX - state.pointerStart.x
    const dy = ev.clientY - state.pointerStart.y
    if (dx * dx + dy * dy > 16) state.dragMoved = true
    if (state.draggingNode) {
      state.draggingNode.x = w.x
      state.draggingNode.y = w.y
      state.alpha = Math.max(state.alpha, 0.15)
    } else if (state.panning) {
      state.camera.x = state.cameraStart.x + dx
      state.camera.y = state.cameraStart.y + dy
    }
    return
  }

  const hitN = hitTestNode(w.x, w.y)
  const hitE = hitN ? null : hitTestEdge(w.x, w.y)
  state.hoveredNode = hitN
  state.hoveredEdge = hitE
  canvas.style.cursor = hitN || hitE ? 'pointer' : 'grab'

  const tip = $('tooltip')
  if (hitN) {
    const st = nodeStyle(hitN)
    tip.innerHTML = `<div><b>${escapeHtml(hitN.label)}</b></div>
      <div class="muted">${st.label}${hitN.project ? ' · ' + escapeHtml(hitN.project) : ''}</div>`
    tip.style.left = Math.min(rect.width - 260, sx + 14) + 'px'
    tip.style.top = Math.min(rect.height - 64, sy + 14) + 'px'
    tip.classList.remove('hidden')
  } else if (hitE) {
    tip.innerHTML = `<div><b style="color:${edgeColor(hitE)}">${escapeHtml(hitE.rel)}</b> (${hitE.origin})</div>
      <div class="muted">${hitE.count ? hitE.count + ' links' : hitE.confidence !== undefined ? 'confidence ' + hitE.confidence : ''}</div>`
    tip.style.left = Math.min(rect.width - 260, sx + 14) + 'px'
    tip.style.top = Math.min(rect.height - 64, sy + 14) + 'px'
    tip.classList.remove('hidden')
  } else {
    tip.classList.add('hidden')
  }
})

canvas.addEventListener('pointerup', (ev) => {
  const wasDrag = state.dragMoved
  state.draggingNode = null
  state.panning = false
  canvas.classList.remove('dragging')
  if (wasDrag) return

  const rect = canvas.getBoundingClientRect()
  const w = screenToWorld(ev.clientX - rect.left, ev.clientY - rect.top)
  const hitN = hitTestNode(w.x, w.y)
  if (hitN) return selectNode(hitN)
  const hitE = hitTestEdge(w.x, w.y)
  if (hitE) return selectEdge(hitE)
  state.selectedNode = null
  state.selectedEdge = null
  renderInspector()
})

canvas.addEventListener('dblclick', (ev) => {
  const rect = canvas.getBoundingClientRect()
  const w = screenToWorld(ev.clientX - rect.left, ev.clientY - rect.top)
  const hitN = hitTestNode(w.x, w.y)
  if (!hitN) return
  if (state.level === 'projects') {
    loadProjectView(hitN.key)
  } else if (hitN.external && hitN.project) {
    loadProjectView(hitN.project, hitN.id)
  } else {
    expandNode(hitN.id)
  }
})

canvas.addEventListener(
  'wheel',
  (ev) => {
    ev.preventDefault()
    const rect = canvas.getBoundingClientRect()
    const sx = ev.clientX - rect.left
    const sy = ev.clientY - rect.top
    const before = screenToWorld(sx, sy)
    const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12
    const nextScale = Math.max(0.18, Math.min(4.0, state.camera.scale * factor))
    state.camera.scale = nextScale
    state.camera.x = sx - rect.width / 2 - before.x * nextScale
    state.camera.y = sy - rect.height / 2 - before.y * nextScale

    // Semantic zoom transition between project overview and entity graph
    const now = Date.now()
    if (now > state.zoomDrillCooldown) {
      if (state.level === 'projects' && nextScale >= 2.2) {
        const target = state.hoveredNode || state.selectedNode
        if (target?.key) {
          state.zoomDrillCooldown = now + 800
          loadProjectView(target.key)
        }
      } else if (state.level === 'project' && nextScale <= 0.24) {
        state.zoomDrillCooldown = now + 800
        loadProjectsView()
      }
    }
  },
  { passive: false },
)

// Controls & filters
$('zoomInBtn').onclick = () => {
  state.camera.scale = Math.min(4, state.camera.scale * 1.25)
}
$('zoomOutBtn').onclick = () => {
  state.camera.scale = Math.max(0.2, state.camera.scale / 1.25)
}
$('fitBtn').onclick = () => fitToView()
$('reheatBtn').onclick = () => {
  state.alpha = 1
}
$('backToProjectsBtn').onclick = () => loadProjectsView()
$('clearSelectionBtn').onclick = () => {
  state.selectedNode = null
  state.selectedEdge = null
  state.highlightIds.clear()
  renderInspector()
}

$('toggleInferred').onchange = (ev) => {
  state.includeInferred = ev.target.checked
  refreshGraphOnly()
}
$('minConfidence').oninput = (ev) => {
  state.minConfidence = Number(ev.target.value)
  $('confidenceVal').textContent = state.minConfidence.toFixed(2)
}
$('minConfidence').onchange = () => refreshGraphOnly()
$('toggleArtifacts').onchange = (ev) => {
  state.includeArtifacts = ev.target.checked
  refreshGraphOnly()
}
$('nodeLimit').onchange = (ev) => {
  state.limit = Number(ev.target.value)
  refreshGraphOnly()
}

async function refreshGraphOnly() {
  if (state.level === 'project' && state.projectKey)
    await loadProjectView(state.projectKey)
  else await loadProjectsView()
}

$('inferBtn').onclick = async () => {
  try {
    const res = await api('/api/infer', {
      method: 'POST',
      body: JSON.stringify({ full: false }),
    })
    toast(
      res.queued
        ? 'Scan & inference requested on live watcher'
        : `Inference done (${res.entities} entities, ${res.inferred} inferred)`,
    )
    await refreshAll()
  } catch (e) {
    toast('Error: ' + e.message)
  }
}

// Search bar
let searchTimer
const searchInput = $('searchInput')
const searchResults = $('searchResults')
searchInput.oninput = () => {
  clearTimeout(searchTimer)
  const q = searchInput.value.trim()
  if (!q) {
    searchResults.classList.add('hidden')
    state.highlightIds.clear()
    return
  }
  searchTimer = setTimeout(async () => {
    try {
      const hits = await api('/api/search?q=' + encodeURIComponent(q))
      if (!hits.length) {
        searchResults.innerHTML = '<div class="search-item muted">No matches</div>'
      } else {
        searchResults.innerHTML = hits
          .map(
            (h, i) => `<div class="search-item" data-hit="${i}">
              <div style="min-width:0">
                <div class="mono truncate">${escapeHtml(h.label)}</div>
                <div class="muted" style="font-size:11px">${escapeHtml(h.project || '')} · ${escapeHtml(h.role || h.kind)}</div>
              </div>
              <span class="tag">${h.graph_match ? 'graph' : h.path_match ? 'path' : h.similarity ? h.similarity.toFixed(2) : ''}</span>
            </div>`,
          )
          .join('')
        searchResults.querySelectorAll('[data-hit]').forEach((el) => {
          el.onclick = async () => {
            const h = hits[Number(el.dataset.hit)]
            searchResults.classList.add('hidden')
            if (h.project) {
              await loadProjectView(h.project, h.id)
              if (!state.nodeMap.has(h.id)) await expandNode(h.id)
              const node = state.nodeMap.get(h.id)
              if (node) {
                state.highlightIds.add(node.id)
                selectNode(node)
                centerOn(node)
              }
            }
          }
        })
      }
      searchResults.classList.remove('hidden')
    } catch {}
  }, 180)
}

document.addEventListener('click', (ev) => {
  if (!ev.target.closest('.search-wrap')) searchResults.classList.add('hidden')
})

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    if (!$('addModal').classList.contains('hidden')) closeAddModal()
    else if (state.level === 'project') loadProjectsView()
  }
})

// Add Project Modal + Directory Browser
let browseParent = null
async function browseTo(dir) {
  const err = $('addError')
  err.classList.add('hidden')
  try {
    const q = dir ? '?path=' + encodeURIComponent(dir) : ''
    const data = await api('/api/browse' + q)
    $('addPathInput').value = data.path
    $('browseCurrent').textContent = data.path
    browseParent = data.parent
    $('browseUpBtn').disabled = !data.parent
    const list = $('browseList')
    if (!data.dirs.length) {
      list.innerHTML = '<div class="browser-row muted">No subdirectories</div>'
    } else {
      list.innerHTML = data.dirs
        .map(
          (d) => `<div class="browser-row" data-path="${escapeHtml(d.path)}">
            <span class="mono truncate">📁 ${escapeHtml(d.name)}</span>
            <span style="display:flex;gap:4px">
              ${d.isGit ? '<span class="tag" style="color:#34d399;border-color:rgba(16,185,129,0.4)">git</span>' : ''}
              ${d.alreadyAdded ? '<span class="tag">added</span>' : ''}
            </span>
          </div>`,
        )
        .join('')
      list.querySelectorAll('[data-path]').forEach((row) => {
        row.onclick = () => browseTo(row.dataset.path)
      })
    }
  } catch (e) {
    err.textContent = e.message
    err.classList.remove('hidden')
  }
}

function openAddModal() {
  $('addForceCheck').checked = false
  $('addError').classList.add('hidden')
  $('addModal').classList.remove('hidden')
  browseTo('')
}

function closeAddModal() {
  $('addModal').classList.add('hidden')
}

$('addProjectBtn').onclick = openAddModal
$('closeAddModal').onclick = closeAddModal
$('cancelAddBtn').onclick = closeAddModal
$('browseUpBtn').onclick = () => browseParent && browseTo(browseParent)
$('browseGoBtn').onclick = () => browseTo($('addPathInput').value.trim())
$('confirmAddBtn').onclick = async () => {
  const path = $('addPathInput').value.trim()
  const force = $('addForceCheck').checked
  const err = $('addError')
  err.classList.add('hidden')
  if (!path) {
    err.textContent = 'Enter or select a directory path.'
    err.classList.remove('hidden')
    return
  }
  try {
    await api('/api/roots', {
      method: 'POST',
      body: JSON.stringify({ path, force }),
    })
    closeAddModal()
    toast('Added project root')
    await refreshAll()
  } catch (e) {
    err.textContent = e.message
    err.classList.remove('hidden')
  }
}

// Boot
window.addEventListener('resize', resizeCanvas)
resizeCanvas()
requestAnimationFrame(render)
await loadStatus()
await loadProjectsView()
setInterval(() => loadStatus().catch(() => {}), 5000)
