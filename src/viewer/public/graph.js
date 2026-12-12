// The graph view: entities as nodes, and their parent links, relations and
// mentions as edges, laid out by a small force simulation. Text only ever goes
// in as text, never as markup.

const SVG_NS = 'http://www.w3.org/2000/svg';
const RADIUS = 9;
const ROOT_RADIUS = 13;
const LABEL_LENGTH = 26;
const EDGE_LENGTH = { child: 70, relation: 110, mention: 130 };

function svg(tag, attrs = {}, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, v);
  for (const c of children) el.append(c instanceof Node ? c : String(c));
  return el;
}

// A color for each type. Types get evenly spread hues in name order, so similar
// names don't end up with similar colors; a type seen before the list loads
// gets the next free hue.
const colors = new Map();

export function setTypes(names) {
  colors.clear();
  [...names].sort().forEach((name, i) => colors.set(name, `hsl(${(i * 137.5 + 10) % 360} 62% 52%)`));
}

export function typeColor(type) {
  if (!colors.has(type)) colors.set(type, `hsl(${(colors.size * 137.5 + 10) % 360} 62% 52%)`);
  return colors.get(type);
}

const truncate = (text, n) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

export class GraphView {
  constructor(container, { onSelect, onExpand }) {
    this.onSelect = onSelect;
    this.onExpand = onExpand;
    this.nodes = new Map();
    this.edges = new Map();
    this.selected = null;
    this.view = { x: 0, y: 0, k: 1 };
    this.alpha = 0;
    this.frame = null;

    const arrow = (id, cls) => svg('marker', { id, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse', class: cls },
      svg('path', { d: 'M0,0 L10,5 L0,10 z' }));
    this.edgeLayer = svg('g');
    this.nodeLayer = svg('g');
    this.viewport = svg('g', {}, this.edgeLayer, this.nodeLayer);
    this.svg = svg('svg', { class: 'graph-svg', role: 'img', 'aria-label': 'Graph of entities' },
      svg('defs', {}, arrow('arrow-relation', 'arrow-relation'), arrow('arrow-child', 'arrow-child'), arrow('arrow-mention', 'arrow-mention')),
      this.viewport);
    container.append(this.svg);
    this.#bindPanZoom();
  }

  has(key) {
    return this.nodes.has(key);
  }

  get size() {
    return this.nodes.size;
  }

  clear() {
    this.nodes.clear();
    this.edges.clear();
    this.edgeLayer.replaceChildren();
    this.nodeLayer.replaceChildren();
    this.selected = null;
    this.view = { x: 0, y: 0, k: 1 };
    this.#applyView();
  }

  // Adds the entity in `view` (from /api/entities/:key) and its edges to nodes
  // already shown. With withNeighbors, adds its parent, children, relations'
  // other ends and mentions too.
  add(view, { withNeighbors = false } = {}) {
    const { entity } = view;
    const center = this.nodes.get(entity.key);
    const node = this.#addNode(entity, center ? null : this.#freeSpot());
    if (withNeighbors) node.expanded = true;
    const near = (n) => this.#addNode(n, { x: node.x + (Math.random() - 0.5) * 60, y: node.y + (Math.random() - 0.5) * 60 });
    const link = (other, make) => {
      if (!other) return;
      if (withNeighbors) near(other);
      if (this.nodes.has(other.key)) make();
    };

    const parent = view.ancestors[0];
    link(parent, () => this.#addEdge(`child:${entity.key}`, parent.key, entity.key, 'child'));
    for (const child of view.children) link(child, () => this.#addEdge(`child:${child.key}`, entity.key, child.key, 'child'));
    for (const { relation, entity: other } of view.related) {
      link(other, () => this.#addEdge(relation.key, relation.from, relation.to, 'relation', relation.type));
    }
    for (const other of view.mentions) link(other, () => this.#addEdge(`mention:${entity.key}:${other.key}`, entity.key, other.key, 'mention'));

    this.#render();
    this.#heat(withNeighbors ? 1 : 0.5);
  }

  select(key) {
    this.selected = key;
    for (const node of this.nodes.values()) node.el.classList.toggle('selected', node.key === key);
  }

  // Zooms and pans so every node is visible.
  fit() {
    if (this.nodes.size === 0) return;
    const xs = [...this.nodes.values()].map((n) => n.x);
    const ys = [...this.nodes.values()].map((n) => n.y);
    const { width, height } = this.svg.getBoundingClientRect();
    // Hidden, so there's nothing to fit to.
    if (!width || !height) return;
    // Room for the labels, which hang below and to the sides of the circles.
    const pad = 90;
    const w = Math.max(...xs) - Math.min(...xs) + pad * 2;
    const h = Math.max(...ys) - Math.min(...ys) + pad * 2;
    const k = Math.min(1.5, width / w, height / h);
    this.view = {
      k,
      x: width / 2 - k * ((Math.max(...xs) + Math.min(...xs)) / 2),
      y: height / 2 - k * ((Math.max(...ys) + Math.min(...ys)) / 2),
    };
    this.#applyView();
  }

  // Fits once the layout has spread out, rather than while nodes are still bunched up.
  fitWhenSettled() {
    if (this.frame) this.pendingFit = true;
    else this.fit();
  }

  // Keeps the node in view without changing the zoom.
  centerOn(key) {
    const node = this.nodes.get(key);
    if (!node) return;
    const { width, height } = this.svg.getBoundingClientRect();
    this.view = { ...this.view, x: width / 2 - this.view.k * node.x, y: height / 2 - this.view.k * node.y };
    this.#applyView();
  }

  #freeSpot() {
    if (this.nodes.size === 0) return { x: 0, y: 0 };
    const { width, height } = this.svg.getBoundingClientRect();
    const cx = (width / 2 - this.view.x) / this.view.k;
    const cy = (height / 2 - this.view.y) / this.view.k;
    return { x: cx + (Math.random() - 0.5) * 200, y: cy + (Math.random() - 0.5) * 200 };
  }

  #addNode(entity, spot) {
    const existing = this.nodes.get(entity.key);
    if (existing) {
      existing.type = entity.type;
      existing.summary = entity.summary;
      return existing;
    }
    const node = { key: entity.key, type: entity.type, summary: entity.summary, x: spot.x, y: spot.y, vx: 0, vy: 0, fixed: false, expanded: false };
    this.nodes.set(node.key, node);
    return node;
  }

  #addEdge(id, source, target, kind, label) {
    if (this.edges.has(id) || source === target) return;
    this.edges.set(id, { id, source, target, kind, label });
  }

  // Creates elements for new nodes and edges.
  #render() {
    for (const edge of this.edges.values()) {
      if (edge.el) continue;
      const line = svg('line', { class: `edge edge-${edge.kind}`, 'marker-end': `url(#arrow-${edge.kind})` });
      const label = edge.label ? svg('text', { class: 'edge-label' }, edge.label) : null;
      edge.el = svg('g', {}, line, ...(label ? [label] : []));
      edge.line = line;
      edge.text = label;
      this.edgeLayer.append(edge.el);
    }
    for (const node of this.nodes.values()) {
      const r = node.key === 'root_memory' ? ROOT_RADIUS : RADIUS;
      node.r = r;
      if (!node.el) {
        node.circle = svg('circle', { r });
        node.label = svg('text', { class: 'node-label', y: r + 13 });
        node.tip = svg('title');
        node.el = svg('g', { class: 'node', tabindex: 0 }, node.tip, node.circle, node.label);
        this.#bindNode(node);
        this.nodeLayer.append(node.el);
      }
      node.circle.setAttribute('fill', typeColor(node.type));
      node.label.textContent = truncate(node.summary, LABEL_LENGTH);
      node.tip.textContent = `${node.summary}\n${node.type} · ${node.key}${node.expanded ? '' : '\nDouble-click to expand'}`;
      node.el.classList.toggle('collapsed', !node.expanded);
      node.el.classList.toggle('selected', node.key === this.selected);
    }
    this.#draw();
  }

  #draw() {
    for (const node of this.nodes.values()) node.el.setAttribute('transform', `translate(${node.x},${node.y})`);
    for (const edge of this.edges.values()) {
      const a = this.nodes.get(edge.source);
      const b = this.nodes.get(edge.target);
      if (!a || !b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const d = Math.hypot(dx, dy) || 1;
      // Stop at the circles' edges, so the arrowhead shows.
      edge.line.setAttribute('x1', a.x + (dx / d) * a.r);
      edge.line.setAttribute('y1', a.y + (dy / d) * a.r);
      edge.line.setAttribute('x2', b.x - (dx / d) * (b.r + 2));
      edge.line.setAttribute('y2', b.y - (dy / d) * (b.r + 2));
      if (edge.text) {
        edge.text.setAttribute('x', (a.x + b.x) / 2);
        edge.text.setAttribute('y', (a.y + b.y) / 2 - 4);
      }
    }
  }

  #heat(alpha) {
    this.alpha = Math.max(this.alpha, alpha);
    if (!this.frame) this.frame = requestAnimationFrame(() => this.#tick());
  }

  #tick() {
    this.frame = null;
    const nodes = [...this.nodes.values()];
    const strength = this.alpha;

    // Every pair pushes apart, more strongly when close.
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i];
        const b = nodes[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 1) {
          dx = Math.random() - 0.5;
          dy = Math.random() - 0.5;
          d2 = 1;
        }
        if (d2 > 160000) continue;
        const f = (900 * strength) / d2;
        a.vx -= dx * f;
        a.vy -= dy * f;
        b.vx += dx * f;
        b.vy += dy * f;
      }
    }
    // Edges pull their ends toward a resting length.
    for (const edge of this.edges.values()) {
      const a = this.nodes.get(edge.source);
      const b = this.nodes.get(edge.target);
      if (!a || !b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const d = Math.hypot(dx, dy) || 1;
      const f = ((d - EDGE_LENGTH[edge.kind]) / d) * 0.06 * strength;
      a.vx += dx * f;
      a.vy += dy * f;
      b.vx -= dx * f;
      b.vy -= dy * f;
    }
    for (const node of nodes) {
      // A weak pull to the middle keeps unconnected groups from drifting off.
      node.vx -= node.x * 0.002 * strength;
      node.vy -= node.y * 0.002 * strength;
      if (node.fixed) {
        node.vx = 0;
        node.vy = 0;
        continue;
      }
      node.vx *= 0.6;
      node.vy *= 0.6;
      node.x += node.vx;
      node.y += node.vy;
    }
    this.#draw();
    this.alpha *= 0.97;
    if (this.alpha > 0.02) {
      this.frame = requestAnimationFrame(() => this.#tick());
    } else if (this.pendingFit) {
      this.pendingFit = false;
      this.fit();
    }
  }

  #toGraph(event) {
    const box = this.svg.getBoundingClientRect();
    return { x: (event.clientX - box.left - this.view.x) / this.view.k, y: (event.clientY - box.top - this.view.y) / this.view.k };
  }

  #bindNode(node) {
    let drag = null;
    node.el.addEventListener('pointerdown', (event) => {
      event.stopPropagation();
      node.el.setPointerCapture(event.pointerId);
      drag = { start: { x: event.clientX, y: event.clientY }, moved: false };
      node.fixed = true;
    });
    node.el.addEventListener('pointermove', (event) => {
      if (!drag) return;
      if (Math.hypot(event.clientX - drag.start.x, event.clientY - drag.start.y) > 3) drag.moved = true;
      if (!drag.moved) return;
      Object.assign(node, this.#toGraph(event));
      this.#draw();
      this.#heat(0.3);
    });
    node.el.addEventListener('pointerup', () => {
      if (drag && !drag.moved) this.onSelect(node.key);
      // A node someone dragged stays where they put it.
      node.fixed = Boolean(drag?.moved);
      drag = null;
    });
    node.el.addEventListener('dblclick', (event) => {
      event.stopPropagation();
      this.onExpand(node.key);
    });
    node.el.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') this.onSelect(node.key);
      if (event.key === ' ') {
        event.preventDefault();
        this.onExpand(node.key);
      }
    });
  }

  #bindPanZoom() {
    let pan = null;
    this.svg.addEventListener('pointerdown', (event) => {
      this.svg.setPointerCapture(event.pointerId);
      pan = { x: event.clientX - this.view.x, y: event.clientY - this.view.y };
      this.svg.classList.add('panning');
    });
    this.svg.addEventListener('pointermove', (event) => {
      if (!pan) return;
      this.view.x = event.clientX - pan.x;
      this.view.y = event.clientY - pan.y;
      this.#applyView();
    });
    const endPan = () => {
      pan = null;
      this.svg.classList.remove('panning');
    };
    this.svg.addEventListener('pointerup', endPan);
    this.svg.addEventListener('pointercancel', endPan);
    this.svg.addEventListener('wheel', (event) => {
      event.preventDefault();
      const box = this.svg.getBoundingClientRect();
      const px = event.clientX - box.left;
      const py = event.clientY - box.top;
      const k = Math.min(4, Math.max(0.15, this.view.k * Math.exp(-event.deltaY * 0.0015)));
      // Zoom around the pointer.
      this.view.x = px - ((px - this.view.x) * k) / this.view.k;
      this.view.y = py - ((py - this.view.y) * k) / this.view.k;
      this.view.k = k;
      this.#applyView();
    }, { passive: false });
  }

  #applyView() {
    this.viewport.setAttribute('transform', `translate(${this.view.x},${this.view.y}) scale(${this.view.k})`);
  }
}
