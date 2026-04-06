import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';

const KIND_COLORS = {
  article: '#c8902e',   // brass
  stub: '#4a6b7c',      // ink-quill
  category: '#b8503c',  // rubric
};

const KIND_RADII = { article: 6, stub: 4, category: 8 };

export default function GraphView({ onOpenPage }) {
  const canvasRef = useRef(null);
  const simRef = useRef(null);
  const rafRef = useRef(null);
  const [graphData, setGraphData] = useState(null);
  const [hovered, setHovered] = useState(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState('all'); // all | article | stub | category

  // Drag state
  const dragRef = useRef({ active: false, node: null, offsetX: 0, offsetY: 0 });

  // Camera state
  const camRef = useRef({ x: 0, y: 0, zoom: 1 });
  const panRef = useRef({ active: false, startX: 0, startY: 0, camStartX: 0, camStartY: 0 });

  useEffect(() => {
    api.graph().then((data) => {
      setGraphData(data);
      setLoading(false);
    }).catch(() => setLoading(false));
  }, []);

  // Initialize simulation when data arrives
  useEffect(() => {
    if (!graphData || !canvasRef.current) return;

    const { nodes, edges } = graphData;
    if (nodes.length === 0) return;

    // Create simulation nodes with initial positions
    const w = canvasRef.current.width;
    const h = canvasRef.current.height;

    const simNodes = nodes.map((n, i) => ({
      ...n,
      x: w / 2 + (Math.cos(i * 2.399) * Math.min(w, h) * 0.3),
      y: h / 2 + (Math.sin(i * 2.399) * Math.min(w, h) * 0.3),
      vx: 0,
      vy: 0,
    }));

    const nodeMap = new Map(simNodes.map((n) => [n.id, n]));
    const simEdges = edges
      .map((e) => ({ source: nodeMap.get(e.source), target: nodeMap.get(e.target) }))
      .filter((e) => e.source && e.target);

    // Pre-compute adjacency for link force
    const adjacency = new Map();
    for (const n of simNodes) adjacency.set(n.id, []);
    for (const e of simEdges) {
      adjacency.get(e.source.id).push(e.target);
      adjacency.get(e.target.id).push(e.source);
    }

    simRef.current = { nodes: simNodes, edges: simEdges, nodeMap, adjacency, alpha: 1 };

    // Reset camera
    camRef.current = { x: 0, y: 0, zoom: 1 };

    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, [graphData]);

  // Tick loop
  useEffect(() => {
    if (!simRef.current || !canvasRef.current) return;

    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');

    function tick() {
      const sim = simRef.current;
      if (!sim) return;

      const { nodes, edges, adjacency } = sim;
      const cam = camRef.current;

      // Only simulate if alpha > threshold
      if (sim.alpha > 0.001) {
        sim.alpha *= 0.995;

        // Center gravity
        const cx = canvas.width / 2;
        const cy = canvas.height / 2;

        for (const n of nodes) {
          // Gravity toward center
          n.vx += (cx - n.x) * 0.0003;
          n.vy += (cy - n.y) * 0.0003;
        }

        // Repulsion (Barnes-Hut would be better for large graphs but this is fine for <500 nodes)
        for (let i = 0; i < nodes.length; i++) {
          for (let j = i + 1; j < nodes.length; j++) {
            const a = nodes[i], b = nodes[j];
            let dx = b.x - a.x, dy = b.y - a.y;
            let dist = Math.sqrt(dx * dx + dy * dy) || 1;
            if (dist > 400) continue;
            const force = -120 / (dist * dist);
            const fx = dx / dist * force;
            const fy = dy / dist * force;
            a.vx -= fx; a.vy -= fy;
            b.vx += fx; b.vy += fy;
          }
        }

        // Link spring
        for (const e of edges) {
          const dx = e.target.x - e.source.x;
          const dy = e.target.y - e.source.y;
          const dist = Math.sqrt(dx * dx + dy * dy) || 1;
          const desired = 80;
          const force = (dist - desired) * 0.005;
          const fx = dx / dist * force;
          const fy = dy / dist * force;
          e.source.vx += fx; e.source.vy += fy;
          e.target.vx -= fx; e.target.vy -= fy;
        }

        // Apply velocities with damping
        for (const n of nodes) {
          if (dragRef.current.active && dragRef.current.node === n) continue;
          n.vx *= 0.88;
          n.vy *= 0.88;
          n.x += n.vx * sim.alpha;
          n.y += n.vy * sim.alpha;
        }
      }

      // Draw
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.save();
      ctx.translate(cam.x, cam.y);
      ctx.scale(cam.zoom, cam.zoom);

      // Edges
      ctx.lineWidth = 0.5 / cam.zoom;
      for (const e of edges) {
        if (filter !== 'all' && e.source.kind !== filter && e.target.kind !== filter) continue;
        const isHighlight = hovered && (e.source.id === hovered || e.target.id === hovered);
        ctx.strokeStyle = isHighlight ? 'rgba(200,144,46,0.6)' : 'rgba(93,82,70,0.2)';
        ctx.lineWidth = isHighlight ? 1.5 / cam.zoom : 0.5 / cam.zoom;
        ctx.beginPath();
        ctx.moveTo(e.source.x, e.source.y);
        ctx.lineTo(e.target.x, e.target.y);
        ctx.stroke();
      }

      // Nodes
      for (const n of nodes) {
        if (filter !== 'all' && n.kind !== filter) continue;
        const r = KIND_RADII[n.kind] || 5;
        const isHovered = n.id === hovered;
        const isNeighbor = hovered && simRef.current.adjacency.get(hovered)?.some((nb) => nb.id === n.id);

        ctx.beginPath();
        ctx.arc(n.x, n.y, (isHovered ? r * 1.6 : r) / cam.zoom, 0, Math.PI * 2);

        if (isHovered) {
          ctx.fillStyle = '#e6b15a';
          ctx.shadowColor = 'rgba(200,144,46,0.5)';
          ctx.shadowBlur = 12;
        } else if (isNeighbor) {
          ctx.fillStyle = KIND_COLORS[n.kind] || '#c8902e';
          ctx.shadowColor = 'transparent';
          ctx.shadowBlur = 0;
        } else if (hovered) {
          ctx.fillStyle = (KIND_COLORS[n.kind] || '#c8902e') + '44';
          ctx.shadowColor = 'transparent';
          ctx.shadowBlur = 0;
        } else {
          ctx.fillStyle = KIND_COLORS[n.kind] || '#c8902e';
          ctx.shadowColor = 'transparent';
          ctx.shadowBlur = 0;
        }
        ctx.fill();
        ctx.shadowBlur = 0;
      }

      // Labels for hovered node and neighbors
      if (hovered) {
        const showLabels = [hovered, ...(simRef.current.adjacency.get(hovered) || []).map((n) => n.id)];
        ctx.font = `${11 / cam.zoom}px 'IBM Plex Mono', monospace`;
        ctx.textAlign = 'center';
        for (const id of showLabels) {
          const n = simRef.current.nodeMap.get(id);
          if (!n) continue;
          if (filter !== 'all' && n.kind !== filter) continue;
          const label = n.title.length > 30 ? n.title.slice(0, 28) + '...' : n.title;
          const r = KIND_RADII[n.kind] || 5;
          const yOff = (r + 14) / cam.zoom;
          ctx.fillStyle = id === hovered ? '#e8e1d0' : '#b8ad95';
          ctx.fillText(label, n.x, n.y + yOff);
        }
      }

      ctx.restore();

      // Stats overlay
      ctx.font = '10px "IBM Plex Mono", monospace';
      ctx.fillStyle = '#5c5246';
      ctx.textAlign = 'left';
      const visNodes = filter === 'all' ? nodes.length : nodes.filter((n) => n.kind === filter).length;
      const visEdges = filter === 'all' ? edges.length : edges.filter((e) => e.source.kind === filter || e.target.kind === filter).length;
      ctx.fillText(`${visNodes} nodes · ${visEdges} edges`, 16, canvas.height - 12);

      rafRef.current = requestAnimationFrame(tick);
    }

    rafRef.current = requestAnimationFrame(tick);
    return () => { if (rafRef.current) cancelAnimationFrame(rafRef.current); };
  }, [graphData, hovered, filter]);

  // Resize canvas to fill container
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ro = new ResizeObserver(() => {
      const rect = canvas.parentElement.getBoundingClientRect();
      canvas.width = rect.width * window.devicePixelRatio;
      canvas.height = rect.height * window.devicePixelRatio;
      canvas.style.width = rect.width + 'px';
      canvas.style.height = rect.height + 'px';
      const ctx = canvas.getContext('2d');
      ctx.scale(window.devicePixelRatio, window.devicePixelRatio);
      // Re-heat simulation slightly on resize
      if (simRef.current) simRef.current.alpha = Math.max(simRef.current.alpha, 0.3);
    });
    ro.observe(canvas.parentElement);
    return () => ro.disconnect();
  }, []);

  // Convert screen coords to graph coords
  const screenToGraph = useCallback((clientX, clientY) => {
    const canvas = canvasRef.current;
    if (!canvas) return { gx: 0, gy: 0 };
    const rect = canvas.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const cam = camRef.current;
    const gx = (sx - cam.x) / cam.zoom;
    const gy = (sy - cam.y) / cam.zoom;
    return { gx, gy };
  }, []);

  const findNodeAt = useCallback((gx, gy) => {
    if (!simRef.current) return null;
    const nodes = simRef.current.nodes;
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i];
      if (filter !== 'all' && n.kind !== filter) continue;
      const r = (KIND_RADII[n.kind] || 5) * 2;
      const dx = gx - n.x, dy = gy - n.y;
      if (dx * dx + dy * dy < r * r / (camRef.current.zoom * camRef.current.zoom)) return n;
    }
    return null;
  }, [filter]);

  const handleMouseDown = useCallback((e) => {
    const { gx, gy } = screenToGraph(e.clientX, e.clientY);
    const node = findNodeAt(gx, gy);
    if (node) {
      dragRef.current = { active: true, node, offsetX: gx - node.x, offsetY: gy - node.y };
      if (simRef.current) simRef.current.alpha = Math.max(simRef.current.alpha, 0.5);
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
      if (simRef.current) simRef.current.alpha = Math.max(simRef.current.alpha, 0.3);
      return;
    }
    if (panRef.current.active) {
      camRef.current.x = panRef.current.camStartX + (e.clientX - panRef.current.startX);
      camRef.current.y = panRef.current.camStartY + (e.clientY - panRef.current.startY);
      return;
    }
    // Hover detection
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

  const handleWheel = useCallback((e) => {
    e.preventDefault();
    const cam = camRef.current;
    const rect = canvasRef.current.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const delta = e.deltaY > 0 ? 0.9 : 1.1;
    const newZoom = Math.max(0.1, Math.min(5, cam.zoom * delta));
    // Zoom toward mouse position
    cam.x = mx - (mx - cam.x) * (newZoom / cam.zoom);
    cam.y = my - (my - cam.y) * (newZoom / cam.zoom);
    cam.zoom = newZoom;
  }, []);

  const resetView = useCallback(() => {
    camRef.current = { x: 0, y: 0, zoom: 1 };
    if (simRef.current) simRef.current.alpha = 1; // re-heat
  }, []);

  if (loading) {
    return (
      <main className="chat graph-view">
        <div className="graph-loading">
          <span className="graph-loading__text">Building graph...</span>
        </div>
      </main>
    );
  }

  if (!graphData || graphData.nodes.length === 0) {
    return (
      <main className="chat graph-view">
        <div className="graph-empty">
          <div className="graph-empty__mark">&#x25CB;</div>
          <div className="graph-empty__text">No pages in the wiki yet. Compile some sources first.</div>
        </div>
      </main>
    );
  }

  return (
    <main className="chat graph-view">
      <div className="graph-toolbar">
        <div className="graph-toolbar__filters">
          {['all', 'article', 'stub', 'category'].map((f) => (
            <button
              key={f}
              className={`graph-filter ${filter === f ? 'active' : ''}`}
              onClick={() => setFilter(f)}
            >
              {f === 'all' ? 'All' : f.charAt(0).toUpperCase() + f.slice(1) + 's'}
            </button>
          ))}
        </div>
        <div className="graph-toolbar__actions">
          <button className="graph-btn" onClick={resetView} title="Reset view">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <polyline points="1 4 1 10 7 10" />
              <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10" />
            </svg>
          </button>
        </div>
      </div>
      <div className="graph-canvas-wrap">
        <canvas
          ref={canvasRef}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={handleMouseUp}
          onDoubleClick={handleDblClick}
          onWheel={handleWheel}
          style={{ cursor: 'grab' }}
        />
      </div>
      <div className="graph-legend">
        <span className="graph-legend__item">
          <span className="graph-legend__dot" style={{ background: KIND_COLORS.article }} />
          Articles
        </span>
        <span className="graph-legend__item">
          <span className="graph-legend__dot" style={{ background: KIND_COLORS.stub }} />
          Stubs
        </span>
        <span className="graph-legend__item">
          <span className="graph-legend__dot" style={{ background: KIND_COLORS.category }} />
          Categories
        </span>
        <span className="graph-legend__sep" />
        <span className="graph-legend__hint">Scroll to zoom · drag to pan · double-click to open</span>
      </div>
    </main>
  );
}
