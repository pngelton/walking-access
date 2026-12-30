/**
 * Walking-access routing engine (v5 of "No Home Left Behind"). Runs in a Web Worker or in Node.
 *
 * Method, as in Notebook 03:
 *   1. Undirected graph from network edges; only the largest connected part is used.
 *   2. Each home and each amenity is linked to its nearest network node; amenities farther than
 *      the snap limit (default 150 m) are left out.
 *   3. One shortest-path search per counted unit (an amenity, or a group sharing a count key, such as
 *      the exits of one MRT station), started from all its members at once, stopped at the routing limit.
 *      Walking distance = amenity snap + network path + home snap, rounded up to whole metres.
 *   4. Output: for each home, the counted units within the limit and their distances, nearest first.
 * Checked against Notebook 03: 10-minute counts identical for 106,206 of 106,215 home-need pairs
 * (the 9 others differ by single-precision rounding at exactly 800 m).
 */

/**
 * Build a compressed adjacency list (both directions) from edge arrays.
 * @param {number} nNodes - number of nodes.
 * @param {Uint32Array} eu - first node of each edge.
 * @param {Uint32Array} ev - second node of each edge.
 * @param {Float32Array} ew - edge length (m).
 * @param {Uint8Array} [skip] - 1 for edges to leave out (closed paths).
 * @returns {{start: Uint32Array, to: Uint32Array, w: Float32Array}} adjacency.
 */
function buildGraph(nNodes, eu, ev, ew, skip) {
  // Count edges per node
  const deg = new Uint32Array(nNodes + 1);
  for (let i = 0; i < eu.length; i++) { if (eu[i] === ev[i] || (skip && skip[i])) continue; deg[eu[i] + 1]++; deg[ev[i] + 1]++; }
  // Running totals: where each node's edges start
  for (let i = 0; i < nNodes; i++) deg[i + 1] += deg[i];
  // Neighbours and lengths
  const to = new Uint32Array(deg[nNodes]), w = new Float32Array(deg[nNodes]), fill = deg.slice(0, nNodes);
  for (let i = 0; i < eu.length; i++) {
    if (eu[i] === ev[i] || (skip && skip[i])) continue;
    // A tiny minimum keeps zero-length links usable
    const len = Math.max(ew[i], 1e-3);
    to[fill[eu[i]]] = ev[i]; w[fill[eu[i]]++] = len;
    to[fill[ev[i]]] = eu[i]; w[fill[ev[i]]++] = len;
  }
  // Return the adjacency
  return { start: deg, to, w };
}

/**
 * Mask of the largest connected part of the graph.
 * @param {{start: Uint32Array, to: Uint32Array}} g - adjacency.
 * @returns {Uint8Array} 1 for nodes in the largest part.
 */
function largestPart(g) {
  const n = g.start.length - 1, lab = new Int32Array(n), stack = new Uint32Array(n);
  let best = 0, bestSize = 0, next = 0;
  for (let s = 0; s < n; s++) {
    // Skip nodes already labelled, and isolated nodes
    if (lab[s] || g.start[s] === g.start[s + 1]) continue;
    next++; let top = 0, size = 0; stack[top++] = s; lab[s] = next;
    // Depth-first walk of this part
    while (top) { const u = stack[--top]; size++; for (let k = g.start[u]; k < g.start[u + 1]; k++) { const v = g.to[k]; if (!lab[v]) { lab[v] = next; stack[top++] = v; } } }
    if (size > bestSize) { bestSize = size; best = next; }
  }
  const keep = new Uint8Array(n);
  for (let i = 0; i < n; i++) keep[i] = lab[i] === best ? 1 : 0;
  return keep;
}

/**
 * Grid of usable nodes for nearest-node look-ups.
 * @param {Float32Array} x - node x (m).
 * @param {Float32Array} y - node y (m).
 * @param {Uint8Array} keep - 1 for usable nodes.
 * @param {number} cell - cell size (m).
 * @returns {{nearest: function(number, number): number[]}} nearest(px, py) -> [node, distance].
 */
function makeGrid(x, y, keep, cell) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < x.length; i++) if (keep[i]) { if (x[i] < x0) x0 = x[i]; if (y[i] < y0) y0 = y[i]; if (x[i] > x1) x1 = x[i]; if (y[i] > y1) y1 = y[i]; }
  const nx = Math.floor((x1 - x0) / cell) + 1, ny = Math.floor((y1 - y0) / cell) + 1, cnt = new Uint32Array(nx * ny + 1);
  const cellOf = i => Math.floor((y[i] - y0) / cell) * nx + Math.floor((x[i] - x0) / cell);
  for (let i = 0; i < x.length; i++) if (keep[i]) cnt[cellOf(i) + 1]++;
  for (let c = 0; c < nx * ny; c++) cnt[c + 1] += cnt[c];
  const ids = new Uint32Array(cnt[nx * ny]), fill = cnt.slice(0, nx * ny);
  for (let i = 0; i < x.length; i++) if (keep[i]) ids[fill[cellOf(i)]++] = i;
  function nearest(px, py) {
    const cx = Math.min(nx - 1, Math.max(0, Math.floor((px - x0) / cell))), cy = Math.min(ny - 1, Math.max(0, Math.floor((py - y0) / cell)));
    let best = -1, bd = Infinity;
    for (let r = 0; r < Math.max(nx, ny); r++) {
      for (let gy = cy - r; gy <= cy + r; gy++) {
        if (gy < 0 || gy >= ny) continue;
        for (let gx = cx - r; gx <= cx + r; gx++) {
          if (gx < 0 || gx >= nx || Math.max(Math.abs(gx - cx), Math.abs(gy - cy)) !== r) continue;
          const c = gy * nx + gx;
          for (let k = cnt[c]; k < cnt[c + 1]; k++) { const i = ids[k], d = (x[i] - px) ** 2 + (y[i] - py) ** 2; if (d < bd) { bd = d; best = i; } }
        }
      }
      // Stop once no unsearched cell can hold a closer node
      if (best >= 0 && Math.sqrt(bd) <= r * cell) break;
    }
    return [best, Math.sqrt(bd)];
  }
  return { nearest };
}

/**
 * Prepare a network and the homes for routing.
 * @param {object} net - {x, y, eu, ev, ew, skip?}: nodes and edges (skip marks closed edges).
 * @param {object} homes - {x, y}: home positions (m).
 * @returns {object} context used by routeUnits and routeOne.
 */
function prepare(net, homes) {
  const n = net.x.length, g = buildGraph(n, net.eu, net.ev, net.ew, net.skip), keep = largestPart(g), grid = makeGrid(net.x, net.y, keep, 200);
  // Link homes to their nearest usable node
  const hN = homes.x.length, hNode = new Uint32Array(hN), hSnap = new Float32Array(hN);
  for (let i = 0; i < hN; i++) { const [nd, d] = grid.nearest(homes.x[i], homes.y[i]); hNode[i] = nd; hSnap[i] = d; }
  // Homes listed by node
  const hs = new Uint32Array(n + 1);
  for (let i = 0; i < hN; i++) hs[hNode[i] + 1]++;
  for (let i = 0; i < n; i++) hs[i + 1] += hs[i];
  const hAt = new Uint32Array(hN), hf = hs.slice(0, n);
  for (let i = 0; i < hN; i++) hAt[hf[hNode[i]]++] = i;
  // Reusable search state
  const cap = g.start[n] + 64;
  return { n, g, keep, grid, hN, hNode, hSnap, hs, hAt, dist: new Float32Array(n).fill(Infinity), touched: new Uint32Array(n),
    heapN: new Uint32Array(cap), heapD: new Float32Array(cap), hBest: new Float32Array(hN).fill(Infinity), hTouched: new Uint32Array(hN),
    keptNodes: keep.reduce((s, v) => s + v, 0) };
}

/**
 * One bounded shortest-path search from several start nodes; reports each home reached once, at its best distance.
 * @param {object} ctx - context from prepare().
 * @param {number[]} srcNode - start nodes.
 * @param {number[]} srcDist - starting distance at each start node (the snap distance).
 * @param {number} limit - routing limit (m).
 * @param {function(number, number)} onHome - called with (home, distance) for every home within the limit.
 */
function search(ctx, srcNode, srcDist, limit, onHome) {
  const { g, dist, touched, heapN, heapD, hs, hAt, hSnap, hBest, hTouched } = ctx;
  let hn = 0, nt = 0, nh = 0;
  // Binary heap on typed arrays (lazy deletion)
  const push = (node, d) => { let i = hn++; while (i > 0) { const p = (i - 1) >> 1; if (heapD[p] <= d) break; heapD[i] = heapD[p]; heapN[i] = heapN[p]; i = p; } heapD[i] = d; heapN[i] = node; };
  for (let k = 0; k < srcNode.length; k++) { const nd = srcNode[k], d = srcDist[k]; if (d < dist[nd]) { if (dist[nd] === Infinity) touched[nt++] = nd; dist[nd] = d; push(nd, d); } }
  while (hn) {
    // Take the nearest node off the heap
    const v = heapN[0], d = heapD[0], ln = heapN[--hn], ld = heapD[hn];
    let i = 0; for (;;) { let c = 2 * i + 1; if (c >= hn) break; if (c + 1 < hn && heapD[c + 1] < heapD[c]) c++; if (heapD[c] >= ld) break; heapD[i] = heapD[c]; heapN[i] = heapN[c]; i = c; }
    heapD[i] = ld; heapN[i] = ln;
    if (d > dist[v]) continue;
    // Homes linked to this node
    for (let k = hs[v]; k < hs[v + 1]; k++) { const h = hAt[k], t = d + hSnap[h]; if (t <= limit && t < hBest[h]) { if (hBest[h] === Infinity) hTouched[nh++] = h; hBest[h] = t; } }
    // Relax the edges
    for (let k = g.start[v]; k < g.start[v + 1]; k++) { const w2 = g.to[k], nd = d + g.w[k]; if (nd <= limit && nd < dist[w2]) { if (dist[w2] === Infinity) touched[nt++] = w2; dist[w2] = nd; push(w2, nd); } }
  }
  // Report the homes and reset the state
  for (let k = 0; k < nh; k++) { const h = hTouched[k]; onHome(h, hBest[h]); hBest[h] = Infinity; }
  for (let k = 0; k < nt; k++) dist[touched[k]] = Infinity;
}

/**
 * Route every counted unit to every home within the limit.
 * @param {object} ctx - context from prepare().
 * @param {object} am - {x, y, unit, nUnits, off?}: amenity points, their counted unit, and 1 for amenities switched off.
 * @param {object} opt - {limit, snap, progress(done, total)}.
 * @returns {object} {off, unit, dist, aSnap, aLinked, dropped}: pairs per home, nearest first.
 */
function routeUnits(ctx, am, opt) {
  const limit = opt.limit ?? 1200, snapMax = opt.snap ?? 150, progress = opt.progress || (() => {});
  // Link amenities; drop those beyond the snap limit
  const aN = am.x.length, aNode = new Int32Array(aN), aSnap = new Float32Array(aN); let dropped = 0;
  for (let j = 0; j < aN; j++) { const [nd, d] = ctx.grid.nearest(am.x[j], am.y[j]); aSnap[j] = d; aNode[j] = d <= snapMax ? nd : -1; if (d > snapMax) dropped++; }
  // Members of each counted unit
  const nU = am.nUnits, us = new Uint32Array(nU + 1);
  for (let j = 0; j < aN; j++) if (aNode[j] >= 0) us[am.unit[j] + 1]++;
  for (let u = 0; u < nU; u++) us[u + 1] += us[u];
  const mem = new Uint32Array(us[nU]), uf = us.slice(0, nU);
  for (let j = 0; j < aN; j++) if (aNode[j] >= 0) mem[uf[am.unit[j]]++] = j;
  // Pairs, grown as needed
  let cap = 1 << 21, pH = new Uint32Array(cap), pU = new Uint32Array(cap), pD = new Uint16Array(cap), np = 0;
  const sN = [], sD = [];
  for (let u = 0; u < nU; u++) {
    if (us[u] === us[u + 1]) continue;
    sN.length = 0; sD.length = 0;
    for (let k = us[u]; k < us[u + 1]; k++) { sN.push(aNode[mem[k]]); sD.push(aSnap[mem[k]]); }
    search(ctx, sN, sD, limit, (h, d) => {
      if (np === cap) { cap *= 2; const a = new Uint32Array(cap), b = new Uint32Array(cap), c = new Uint16Array(cap); a.set(pH); b.set(pU); c.set(pD); pH = a; pU = b; pD = c; }
      // Round up, so "stored distance <= limit" matches "true distance <= limit" for whole-metre limits
      pH[np] = h; pU[np] = u; pD[np++] = Math.ceil(d);
    });
    if (u % 250 === 0) progress(u, nU);
  }
  progress(nU, nU);
  // Group the pairs by home, nearest first
  const hN = ctx.hN, off = new Uint32Array(hN + 1);
  for (let k = 0; k < np; k++) off[pH[k] + 1]++;
  for (let i = 0; i < hN; i++) off[i + 1] += off[i];
  const outU = new Uint32Array(np), outD = new Uint16Array(np), of = off.slice(0, hN);
  for (let k = 0; k < np; k++) { const p = of[pH[k]]++; outU[p] = pU[k]; outD[p] = pD[k]; }
  // Sort each home's pairs by distance (insertion sort: lists are short and nearly random)
  for (let i = 0; i < hN; i++) for (let p = off[i] + 1; p < off[i + 1]; p++) {
    const du = outU[p], dd = outD[p]; let q = p - 1;
    while (q >= off[i] && outD[q] > dd) { outU[q + 1] = outU[q]; outD[q + 1] = outD[q]; q--; }
    outU[q + 1] = du; outD[q + 1] = dd;
  }
  return { off, unit: outU, dist: outD, aSnap, aLinked: Uint8Array.from(aNode, v => v >= 0 ? 1 : 0), dropped };
}

/**
 * Homes within the limit of one new point (for example a planned supermarket).
 * @param {object} ctx - context from prepare().
 * @param {number} px - x (m).
 * @param {number} py - y (m).
 * @param {number} limit - routing limit (m).
 * @param {number} snapMax - snap limit (m).
 * @returns {{homes: Uint32Array, dist: Uint16Array, snap: number}} homes reached and distances.
 */
function routeOne(ctx, px, py, limit, snapMax) {
  const [nd, snap] = ctx.grid.nearest(px, py), H = [], D = [];
  if (snap <= (snapMax ?? 150)) search(ctx, [nd], [snap], limit, (h, d) => { H.push(h); D.push(Math.ceil(d)); });
  return { homes: Uint32Array.from(H), dist: Uint16Array.from(D), snap };
}

if (typeof module !== 'undefined') module.exports = { buildGraph, largestPart, makeGrid, prepare, search, routeUnits, routeOne };
