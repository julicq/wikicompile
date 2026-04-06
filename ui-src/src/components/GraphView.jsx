import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';

const KIND_COLORS = {
  article: '#c8902e',
  stub: '#4a6b7c',
  category: '#b8503c',
};

const KIND_RADII = { article: 5, stub: 3.5, category: 6 };

// Run N ticks of force simulation synchronously (no rendering).
function runSimulation(sim, ticks) {
  const { nodes, edges } = sim;
  for (let t = 0; t < ticks; t++) {
    const alpha = 1 - t / ticks;
    // Gravity toward origin
    for (const n of nodes) {
      n.vx += -n.x * 0.0004;
      n.vy += -n.y * 0.0004;
    }
    // Repulsion
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i], b = nodes[j];
        const dx = b.x - a.x, dy = b.y - a.y;
        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
        if (dist > 500) continue;
        const f = -150 / (dist * dist);
        const fx = (dx / dist) * f, fy = (dy / dist) * f;
        a.vx -= fx; a.vy -= fy;
        b.vx += fx; b.vy += fy;
      }
    }
    // Link spring
    for (const e of edges) {
      const dx = e.target.x - e.source.x, dy = e.target.y - e.source.y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 1;
      const f = (dist - 90) * 0.006;
      const fx = (dx / dist) * f, fy = (dy / dist) * f;
      e.source.vx += fx; e.source.vy += fy;
      e.target.vx -= fx; e.target.vy -= fy;
    }
    // Integrate
    for (const n of nodes) {
      n.vx *= 0.85;
      n.vy *= 0.85;
      n.x += n.vx * alpha;
      n.y += n.vy * alpha;
    }
  }
  // Zero out velocities — layout is settled
  for (const n of nodes) { n.vx = 0; n.vy = 0; }
  sim.alpha = 0;
}

export default function GraphView({ onOpenPage }) {
  const canvasRef = useRef(null);
  const simRef = useRef(null);
  const rafRef = useRef(null);
  const [graphData, setGraphData] = useState(null);
  const [hovered, setHovered] = useState(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState('all');

  const dragRef = useRef({ active: false, node: null, offsetX: 0, offsetY: 0 });
  const camRef = useRef({ x: 0, y: 0, zoom: 1 });
  const panRef = useRef({ active: false, startX: 0, startY: 0, camStartX: 0, camStartY: 0 });
  const dprRef = useRef(window.devicePixelRatio || 1);
  const needsFitRef = useRef(false);

  useEffect(() => {
    api.graph().then((data) => { setGraphData(data); setLoading(false); }).catch(() => setLoading(false));
  }, []);

  // Fit all visible nodes into the viewport
  const fitToWindow = useCallback(() => {
    if (!simRef.current || !canvasRef.current) return;
    const nodes = simRef.current.nodes;
    if (nodes.length === 0) return;
    const dpr = dprRef.current;
    const cw = canvasRef.current.width / dpr;
    const ch = canvasRef.current.height / dpr;

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const n of nodes) {
      if (filter !== 'all' && n.kind !== filter) continue;
      if (n.x < minX) minX = n.x;
      if (n.y < minY) minY = n.y;
      if (n.x > maxX) maxX = n.x;
      if (n.y > maxY) maxY = n.y;
    }
    if (!isFinite(minX)) return;

    const pad = 80;
    const gw = (maxX - minX) || 100;
    const gh = (maxY - minY) || 100;
    const zoom = Math.min((cw - pad * 2) / gw, (ch - pad * 2) / gh, 1.8);
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    camRef.current = { x: cw / 2 - cx * zoom, y: ch / 2 - cy * zoom, zoom };
  }, [filter]);

  // Initialize simulation — run to completion, then fit
  useEffect(() => {
    if (!graphData || !canvasRef.current) return;
    const { nodes, edges } = graphData;
    if (nodes.length === 0) return;

    const spread = Math.max(200, nodes.length * 10);
    const simNodes = nodes.map((n, i) => ({
      ...n,
      x: Math.cos(i * 2.399) * spread,
      y: Math.sin(i * 2.399) * spread,
      vx: 0, vy: 0,
    }));

    const nodeMap = new Map(simNodes.map((n) => [n.id, n]));
    const simEdges = edges
      .map((e) => ({ source: nodeMap.get(e.source), target: nodeMap.get(e.target) }))
      .filter((e) => e.source && e.target);

    const adjacency = new Map();
    for (const n of simNodes) adjacency.set(n.id, []);
    for (const e of simEdges) {
      adjacency.get(e.source.id).push(e.target);
      adjacency.get(e.target.id).push(e.source);
    }

    const sim = { nodes: simNodes, edges: simEdges, nodeMap, adjacency, alpha: 0 };
    // Run layout to completion before any rendering
    runSimulation(sim, 400);
    simRef.current = sim;
    needsFitRef.current = true;

    return () => { if (rafRef.current) cancelAnimationFrame(rafRef.current); };
  }, [graphData, fitToWindow]);

  // Render loop (no physics unless alpha > 0, e.g. after drag)
  useEffect(() => {
    if (!simRef.current || !canvasRef.current) return;
    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');

    function sizeCanvas() {
      const dpr = window.devicePixelRatio || 1;
      dprRef.current = dpr;
      const parent = canvas.parentElement;
      if (!parent) return;
      const rect = parent.getBoundingClientRect();
      const w = Math.round(rect.width);
      const h = Math.round(rect.height);
      if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = w * dpr;
        canvas.height = h * dpr;
        canvas.style.width = w + 'px';
        canvas.style.height = h + 'px';
      }
    }

    function draw() {
      const sim = simRef.current;
      if (!sim) return;
      sizeCanvas();
      if (needsFitRef.current) {
        needsFitRef.current = false;
        fitToWindow();
      }
      const dpr = dprRef.current;
      const { nodes, edges } = sim;
      const cam = camRef.current;
      const cw = canvas.width / dpr;
      const ch = canvas.height / dpr;

      // Run incremental physics if alpha > 0 (from drag / re-layout)
      if (sim.alpha > 0.005) {
        sim.alpha *= 0.97;
        for (const n of nodes) {
          n.vx += -n.x * 0.0004;
          n.vy += -n.y * 0.0004;
        }
        for (let i = 0; i < nodes.length; i++) {
          for (let j = i + 1; j < nodes.length; j++) {
            const a = nodes[i], b = nodes[j];
            const dx = b.x - a.x, dy = b.y - a.y;
            const dist = Math.sqrt(dx * dx + dy * dy) || 1;
            if (dist > 500) continue;
            const f = -150 / (dist * dist);
            a.vx -= (dx / dist) * f; a.vy -= (dy / dist) * f;
            b.vx += (dx / dist) * f; b.vy += (dy / dist) * f;
          }
        }
        for (const e of edges) {
          const dx = e.target.x - e.source.x, dy = e.target.y - e.source.y;
          const dist = Math.sqrt(dx * dx + dy * dy) || 1;
          const f = (dist - 90) * 0.006;
          e.source.vx += (dx / dist) * f; e.source.vy += (dy / dist) * f;
          e.target.vx -= (dx / dist) * f; e.target.vy -= (dy / dist) * f;
        }
        for (const n of nodes) {
          if (dragRef.current.active && dragRef.current.node === n) continue;
          n.vx *= 0.85; n.vy *= 0.85;
          n.x += n.vx * sim.alpha;
          n.y += n.vy * sim.alpha;
        }
      }

      // --- Draw ---
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cw, ch);
      ctx.save();
      ctx.translate(cam.x, cam.y);
      ctx.scale(cam.zoom, cam.zoom);

      // Edges
      for (const e of edges) {
        if (filter !== 'all' && e.source.kind !== filter && e.target.kind !== filter) continue;
        const isHl = hovered && (e.source.id === hovered || e.target.id === hovered);
        ctx.strokeStyle = isHl ? 'rgba(200,144,46,0.7)' : 'rgba(140,125,105,0.3)';
        ctx.lineWidth = (isHl ? 2 : 0.8) / cam.zoom;
        ctx.beginPath();
        ctx.moveTo(e.source.x, e.source.y);
        ctx.lineTo(e.target.x, e.target.y);
        ctx.stroke();
      }

      // Nodes
      for (const n of nodes) {
        if (filter !== 'all' && n.kind !== filter) continue;
        const r = KIND_RADII[n.kind] || 4;
        const drawR = n.id === hovered ? r * 1.4 : r;
        const isNeighbor = hovered && sim.adjacency.get(hovered)?.some((nb) => nb.id === n.id);

        ctx.beginPath();
        ctx.arc(n.x, n.y, drawR, 0, Math.PI * 2);

        if (n.id === hovered) {
          ctx.fillStyle = '#e6b15a';
          ctx.shadowColor = 'rgba(200,144,46,0.5)';
          ctx.shadowBlur = 12;
        } else if (isNeighbor) {
          ctx.fillStyle = KIND_COLORS[n.kind] || '#c8902e';
          ctx.shadowColor = 'transparent'; ctx.shadowBlur = 0;
        } else if (hovered) {
          ctx.fillStyle = (KIND_COLORS[n.kind] || '#c8902e') + '55';
          ctx.shadowColor = 'transparent'; ctx.shadowBlur = 0;
        } else {
          ctx.fillStyle = KIND_COLORS[n.kind] || '#c8902e';
          ctx.shadowColor = 'transparent'; ctx.shadowBlur = 0;
        }
        ctx.fill();
        ctx.shadowBlur = 0;
      }

      ctx.restore();

      // Labels — draw in screen space so font size is always readable
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.font = '9px "IBM Plex Mono", monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      for (const n of nodes) {
        if (filter !== 'all' && n.kind !== filter) continue;
        const r = KIND_RADII[n.kind] || 4;
        const label = n.title.length > 28 ? n.title.slice(0, 26) + '\u2026' : n.title;
        const isHl = n.id === hovered;
        const isNeighbor = hovered && sim.adjacency.get(hovered)?.some((nb) => nb.id === n.id);
        // Convert graph coords to screen coords
        const sx = n.x * cam.zoom + cam.x;
        const sy = n.y * cam.zoom + cam.y + r * cam.zoom + 4;

        if (hovered && !isHl && !isNeighbor) {
          ctx.fillStyle = 'rgba(184,173,149,0.15)';
        } else if (isHl) {
          ctx.fillStyle = '#e8e1d0';
        } else {
          ctx.fillStyle = 'rgba(184,173,149,0.65)';
        }
        ctx.fillText(label, sx, sy);
      }

      // Stats overlay
      ctx.font = '10px "IBM Plex Mono", monospace';
      ctx.fillStyle = '#5c5246';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      const vn = filter === 'all' ? nodes.length : nodes.filter((n) => n.kind === filter).length;
      const ve = filter === 'all' ? edges.length : edges.filter((e) => e.source.kind === filter || e.target.kind === filter).length;
      ctx.fillText(`${vn} nodes \u00b7 ${ve} edges`, 16, ch - 12);

      rafRef.current = requestAnimationFrame(draw);
    }

    rafRef.current = requestAnimationFrame(draw);
    return () => { if (rafRef.current) cancelAnimationFrame(rafRef.current); };
  }, [graphData, hovered, filter]);


  const screenToGraph = useCallback((clientX, clientY) => {
    const canvas = canvasRef.current;
    if (!canvas) return { gx: 0, gy: 0 };
    const rect = canvas.getBoundingClientRect();
    const cam = camRef.current;
    return {
      gx: (clientX - rect.left - cam.x) / cam.zoom,
      gy: (clientY - rect.top - cam.y) / cam.zoom,
    };
  }, []);

  const findNodeAt = useCallback((gx, gy) => {
    if (!simRef.current) return null;
    const cam = camRef.current;
    for (let i = simRef.current.nodes.length - 1; i >= 0; i--) {
      const n = simRef.current.nodes[i];
      if (filter !== 'all' && n.kind !== filter) continue;
      const hitR = (KIND_RADII[n.kind] || 4) + 6 / cam.zoom;
      const dx = gx - n.x, dy = gy - n.y;
      if (dx * dx + dy * dy < hitR * hitR) return n;
    }
    return null;
  }, [filter]);

  const handleMouseDown = useCallback((e) => {
    const { gx, gy } = screenToGraph(e.clientX, e.clientY);
    const node = findNodeAt(gx, gy);
    if (node) {
      dragRef.current = { active: true, node, offsetX: gx - node.x, offsetY: gy - node.y };
      if (simRef.current) simRef.current.alpha = Math.max(simRef.current.alpha, 0.4);
    } else {
      panRef.current = { active: true, startX: e.clientX, startY: e.clientY, camStartX: camRef.current.x, camStartY: camRef.current.y };
    }
  }, [screenToGraph, findNodeAt]);

  const handleMouseMove = useCallback((e) => {
    if (dragRef.current.active) {
      const { gx, gy } = screenToGraph(e.clientX, e.clientY);
      const n = dragRef.current.node;
      n.x = gx - dragRef.current.offsetX;
      n.y = gy - dragRef.current.offsetY;
      n.vx = 0; n.vy = 0;
      if (simRef.current) simRef.current.alpha = Math.max(simRef.current.alpha, 0.2);
      return;
    }
    if (panRef.current.active) {
      camRef.current.x = panRef.current.camStartX + (e.clientX - panRef.current.startX);
      camRef.current.y = panRef.current.camStartY + (e.clientY - panRef.current.startY);
      return;
    }
    const { gx, gy } = screenToGraph(e.clientX, e.clientY);
    const node = findNodeAt(gx, gy);
    setHovered(node ? node.id : null);
    if (canvasRef.current) canvasRef.current.style.cursor = node ? 'pointer' : 'grab';
  }, [screenToGraph, findNodeAt]);

  const handleMouseUp = useCallback(() => {
    dragRef.current = { active: false, node: null, offsetX: 0, offsetY: 0 };
    panRef.current = { ...panRef.current, active: false };
  }, []);

  const handleDblClick = useCallback((e) => {
    const { gx, gy } = screenToGraph(e.clientX, e.clientY);
    const node = findNodeAt(gx, gy);
    if (node) onOpenPage(node.id);
  }, [screenToGraph, findNodeAt, onOpenPage]);

  const zoomAt = useCallback((cx, cy, factor) => {
    const cam = camRef.current;
    const newZoom = Math.max(0.15, Math.min(6, cam.zoom * factor));
    cam.x = cx - (cx - cam.x) * (newZoom / cam.zoom);
    cam.y = cy - (cy - cam.y) * (newZoom / cam.zoom);
    cam.zoom = newZoom;
  }, []);

  const handleWheel = useCallback((e) => {
    e.preventDefault();
    const rect = canvasRef.current.getBoundingClientRect();
    const mx = e.clientX - rect.left, my = e.clientY - rect.top;
    // Mac trackpad pinch sends ctrlKey + small deltaY; regular scroll sends larger deltaY
    const delta = e.ctrlKey ? -e.deltaY * 0.01 : -e.deltaY * 0.003;
    const factor = Math.exp(delta);
    zoomAt(mx, my, factor);
  }, [zoomAt]);

  const zoomIn = useCallback(() => {
    if (!canvasRef.current) return;
    const dpr = dprRef.current;
    const cx = canvasRef.current.width / dpr / 2;
    const cy = canvasRef.current.height / dpr / 2;
    zoomAt(cx, cy, 1.3);
  }, [zoomAt]);

  const zoomOut = useCallback(() => {
    if (!canvasRef.current) return;
    const dpr = dprRef.current;
    const cx = canvasRef.current.width / dpr / 2;
    const cy = canvasRef.current.height / dpr / 2;
    zoomAt(cx, cy, 0.7);
  }, [zoomAt]);

  const resetView = useCallback(() => {
    if (simRef.current) {
      simRef.current.alpha = 1;
      // Re-spread nodes
      simRef.current.nodes.forEach((n, i) => {
        const spread = Math.max(200, simRef.current.nodes.length * 10);
        n.x = Math.cos(i * 2.399) * spread;
        n.y = Math.sin(i * 2.399) * spread;
        n.vx = 0; n.vy = 0;
      });
      runSimulation(simRef.current, 400);
      fitToWindow();
    }
  }, [fitToWindow]);

  if (loading) {
    return (<main className="chat graph-view"><div className="graph-loading"><span className="graph-loading__text">Building graph...</span></div></main>);
  }
  if (!graphData || graphData.nodes.length === 0) {
    return (<main className="chat graph-view"><div className="graph-empty"><div className="graph-empty__mark">&#x25CB;</div><div className="graph-empty__text">No pages yet. Compile some sources first.</div></div></main>);
  }

  return (
    <main className="chat graph-view">
      <div className="graph-toolbar">
        <div className="graph-toolbar__filters">
          {['all', 'article', 'stub', 'category'].map((f) => (
            <button key={f} className={`graph-filter ${filter === f ? 'active' : ''}`} onClick={() => setFilter(f)}>
              {f === 'all' ? 'All' : f === 'category' ? 'Categories' : f.charAt(0).toUpperCase() + f.slice(1) + 's'}
            </button>
          ))}
        </div>
        <div className="graph-toolbar__actions">
          <button className="graph-btn" onClick={zoomIn} title="Zoom in">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="11" cy="11" r="8" /><line x1="11" y1="8" x2="11" y2="14" /><line x1="8" y1="11" x2="14" y2="11" /></svg>
          </button>
          <button className="graph-btn" onClick={zoomOut} title="Zoom out">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="11" cy="11" r="8" /><line x1="8" y1="11" x2="14" y2="11" /></svg>
          </button>
          <button className="graph-btn" onClick={fitToWindow} title="Fit to window">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" /></svg>
          </button>
          <button className="graph-btn" onClick={resetView} title="Re-layout">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="1 4 1 10 7 10" /><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10" /></svg>
          </button>
        </div>
      </div>
      <div className="graph-canvas-wrap">
        <canvas ref={canvasRef} onMouseDown={handleMouseDown} onMouseMove={handleMouseMove} onMouseUp={handleMouseUp} onMouseLeave={handleMouseUp} onDoubleClick={handleDblClick} onWheel={handleWheel} style={{ cursor: 'grab' }} />
      </div>
      <div className="graph-legend">
        <span className="graph-legend__item"><span className="graph-legend__dot" style={{ background: KIND_COLORS.article }} /> Articles</span>
        <span className="graph-legend__item"><span className="graph-legend__dot" style={{ background: KIND_COLORS.stub }} /> Stubs</span>
        <span className="graph-legend__item"><span className="graph-legend__dot" style={{ background: KIND_COLORS.category }} /> Categories</span>
        <span className="graph-legend__sep" />
        <span className="graph-legend__hint">Scroll to zoom · drag to pan · double-click to open</span>
      </div>
    </main>
  );
}
