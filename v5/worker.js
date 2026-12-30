// Routing worker for the v5 planner: keeps the network and runs engine.js off the page's main thread.
importScripts('engine.js');
// Network as loaded (x, y, eu, ev, ew); edits are applied on top of it for each run
let base = null;
// Prepared context of the last run (used for single-point routing)
let ctx = null;
// Grid over all nodes, for snapping new paths to the network
let baseGrid = null;

onmessage = e => {
  const m = e.data;
  // New network: keep it and index its nodes
  if (m.cmd === 'net') {
    base = m.net;
    baseGrid = makeGrid(base.x, base.y, new Uint8Array(base.x.length).fill(1), 200);
    postMessage({ type: 'net-ready' });
    return;
  }
  // Full routing run, with closed edges and added paths applied
  if (m.cmd === 'route') {
    const t0 = performance.now();
    // Added paths: an edge between the nodes nearest to each clicked end, as long as the straight line between the clicks
    const add = m.added || [], nE = base.eu.length;
    const eu = new Uint32Array(nE + add.length), ev = new Uint32Array(nE + add.length), ew = new Float32Array(nE + add.length);
    eu.set(base.eu); ev.set(base.ev); ew.set(base.ew);
    add.forEach((p, k) => {
      const a = baseGrid.nearest(p[0], p[1]), b = baseGrid.nearest(p[2], p[3]);
      eu[nE + k] = a[0]; ev[nE + k] = b[0]; ew[nE + k] = Math.hypot(p[2] - p[0], p[3] - p[1]) + a[1] + b[1];
    });
    // Closed edges are skipped
    const skip = new Uint8Array(nE + add.length);
    (m.closed || []).forEach(i => { skip[i] = 1; });
    postMessage({ type: 'progress', stage: 'Building the network', done: 0, total: 1 });
    ctx = prepare({ x: base.x, y: base.y, eu, ev, ew, skip }, m.homes);
    const res = routeUnits(ctx, m.am, { limit: m.limit, snap: m.snap, progress: (d, t) => postMessage({ type: 'progress', stage: 'Routing amenities', done: d, total: t }) });
    postMessage({ type: 'routed', off: res.off, unit: res.unit, dist: res.dist, aLinked: res.aLinked, dropped: res.dropped,
      hSnap: ctx.hSnap, keptNodes: ctx.keptNodes, limit: m.limit, ms: performance.now() - t0 },
      [res.off.buffer, res.unit.buffer, res.dist.buffer, res.aLinked.buffer]);
    return;
  }
  // One new point (for example an added supermarket)
  if (m.cmd === 'one') {
    const r = routeOne(ctx, m.x, m.y, m.limit, m.snap);
    postMessage({ type: 'one', id: m.id, homes: r.homes, dist: r.dist, snap: r.snap }, [r.homes.buffer, r.dist.buffer]);
  }
};
