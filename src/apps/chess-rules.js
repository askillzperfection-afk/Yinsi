// The rules of chess and the computer player, for every app that comes with Yinsi and plays it.
// ---------- the rules ----------
// Squares are 0 (a8) to 63 (h1). A position: { b: 64 characters, w: white to move, c: castling, e: en passant square or -1, h: half-move clock, n: move number }
const Chess = (() => {
  const START = { b: 'rnbqkbnrpppppppp................................PPPPPPPPRNBQKBNR', w: true, c: 'KQkq', e: -1, h: 0, n: 1 };
  const name = (s) => 'abcdefgh'[s & 7] + (8 - (s >> 3));
  const sq = (t) => 'abcdefgh'.indexOf(t[0]) + (8 - Number(t[1])) * 8;
  const isW = (p) => p >= 'A' && p <= 'Z';
  const KN = [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]];
  const DI = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
  const ST = [[-1, 0], [1, 0], [0, -1], [0, 1]];
  const ALL = [...DI, ...ST];
  const go = (s, [dr, dc]) => { const r = (s >> 3) + dr; const c = (s & 7) + dc; return r < 0 || r > 7 || c < 0 || c > 7 ? -1 : r * 8 + c; };
  // Rays and steps, worked out once.
  const table = (dirs, slide) => Array.from({ length: 64 }, (_, s) => dirs.map((d) => { const out = []; let t = go(s, d); while (t >= 0) { out.push(t); if (!slide) break; t = go(t, d); } return out; }).filter((x) => x.length));
  const T = { N: table(KN), K: table(ALL), B: table(DI, true), R: table(ST, true), Q: table(ALL, true) };

  function attacked(b, s, byWhite) {
    const P = byWhite ? 'P' : 'p';
    for (const dc of [-1, 1]) { const t = go(s, [byWhite ? 1 : -1, dc]); if (t >= 0 && b[t] === P) return true; }
    const N = byWhite ? 'N' : 'n'; const K = byWhite ? 'K' : 'k'; const B = byWhite ? 'B' : 'b'; const R = byWhite ? 'R' : 'r'; const Q = byWhite ? 'Q' : 'q';
    for (const [t] of T.N[s]) if (b[t] === N) return true;
    for (const [t] of T.K[s]) if (b[t] === K) return true;
    for (const ray of T.B[s]) for (const t of ray) { const p = b[t]; if (p === '.') continue; if (p === B || p === Q) return true; break; }
    for (const ray of T.R[s]) for (const t of ray) { const p = b[t]; if (p === '.') continue; if (p === R || p === Q) return true; break; }
    return false;
  }
  const inCheck = (p, white = p.w) => attacked(p.b, p.b.indexOf(white ? 'K' : 'k'), !white);

  /** Every move that follows how the pieces go, before looking at check. */
  function pseudo(p, takesOnly) {
    const out = [];
    const { b } = p;
    for (let s = 0; s < 64; s++) {
      const pc = b[s];
      if (pc === '.' || isW(pc) !== p.w) continue;
      const k = pc.toUpperCase();
      if (k === 'P') {
        const dir = p.w ? -8 : 8;
        const last = p.w ? s < 16 : s >= 48;
        const add = (t) => { if (last) for (const q of 'qrbn') out.push({ f: s, t, q }); else out.push({ f: s, t }); };
        if (b[s + dir] === '.' && (!takesOnly || last)) {
          add(s + dir);
          if ((p.w ? s >= 48 : s < 16) && b[s + 2 * dir] === '.' && !takesOnly) out.push({ f: s, t: s + 2 * dir });
        }
        for (const dc of [-1, 1]) {
          const t = go(s, [p.w ? -1 : 1, dc]);
          if (t >= 0 && ((b[t] !== '.' && isW(b[t]) !== p.w) || t === p.e)) add(t);
        }
        continue;
      }
      for (const ray of T[k][s]) for (const t of ray) {
        if (b[t] !== '.') { if (isW(b[t]) !== p.w) out.push({ f: s, t }); break; }
        if (!takesOnly) out.push({ f: s, t });
      }
      if (k === 'K' && !takesOnly) {
        const home = p.w ? 60 : 4;
        if (s === home) {
          const free = (...list) => list.every((x) => b[x] === '.');
          if (p.c.includes(p.w ? 'K' : 'k') && free(home + 1, home + 2) && !attacked(b, home, !p.w) && !attacked(b, home + 1, !p.w)) out.push({ f: s, t: s + 2 });
          if (p.c.includes(p.w ? 'Q' : 'q') && free(home - 1, home - 2, home - 3) && !attacked(b, home, !p.w) && !attacked(b, home - 1, !p.w)) out.push({ f: s, t: s - 2 });
        }
      }
    }
    return out;
  }
  function play(p, m) {
    const a = p.b.split('');
    const pc = a[m.f];
    const pawn = pc === 'P' || pc === 'p';
    const take = a[m.t] !== '.' || (pawn && m.t === p.e);
    a[m.f] = '.';
    if (pawn && m.t === p.e) a[m.t + (p.w ? 8 : -8)] = '.';
    a[m.t] = m.q ? (p.w ? m.q.toUpperCase() : m.q) : pc;
    if ((pc === 'K' || pc === 'k') && Math.abs(m.t - m.f) === 2) { const r = m.t > m.f ? m.t + 1 : m.t - 2; a[(m.f + m.t) / 2] = a[r]; a[r] = '.'; }
    let { c } = p;
    if (c) for (const s of [m.f, m.t]) { const gone = { 60: 'KQ', 4: 'kq', 63: 'K', 56: 'Q', 7: 'k', 0: 'q' }[s]; if (gone) c = [...c].filter((x) => !gone.includes(x)).join(''); }
    return { b: a.join(''), w: !p.w, c, e: pawn && Math.abs(m.t - m.f) === 16 ? (m.f + m.t) / 2 : -1, h: pawn || take ? 0 : p.h + 1, n: p.n + (p.w ? 0 : 1) };
  }
  const legal = (p) => pseudo(p).filter((m) => !inCheck(play(p, m), p.w));
  const text = (m) => name(m.f) + name(m.t) + (m.q || '');
  const parse = (p, t) => legal(p).find((m) => text(m) === t) || null;
  function san(p, m, list = legal(p)) {
    const pc = p.b[m.f].toUpperCase();
    const take = p.b[m.t] !== '.' || (pc === 'P' && m.t === p.e);
    let s;
    if (pc === 'K' && Math.abs(m.t - m.f) === 2) s = m.t > m.f ? 'O-O' : 'O-O-O';
    else if (pc === 'P') s = (take ? `${name(m.f)[0]}x` : '') + name(m.t) + (m.q ? `=${m.q.toUpperCase()}` : '');
    else {
      const same = list.filter((x) => x.t === m.t && x.f !== m.f && p.b[x.f] === p.b[m.f]);
      let from = '';
      if (same.length) from = !same.some((x) => (x.f & 7) === (m.f & 7)) ? name(m.f)[0] : !same.some((x) => (x.f >> 3) === (m.f >> 3)) ? name(m.f)[1] : name(m.f);
      s = pc + from + (take ? 'x' : '') + name(m.t);
    }
    const after = play(p, m);
    return s + (inCheck(after) ? (legal(after).length ? '+' : '#') : '');
  }
  const fen = (p) => `${Array.from({ length: 8 }, (_, r) => p.b.slice(r * 8, r * 8 + 8).replace(/\.+/g, (x) => x.length)).join('/')} ${p.w ? 'w' : 'b'} ${p.c || '-'} ${p.e < 0 ? '-' : name(p.e)} ${p.h} ${p.n}`;
  function fromFen(t) {
    const [b, w, c, e, h, n] = t.split(' ');
    return { b: b.replace(/\//g, '').replace(/\d/g, (d) => '.'.repeat(d)), w: w === 'w', c: c === '-' ? '' : c, e: e === '-' ? -1 : sq(e), h: Number(h) || 0, n: Number(n) || 1 };
  }
  /** What makes two positions the same for the repetition rule: en passant counts only if it can be played. */
  const key = (p) => `${p.b}${p.w ? 'w' : 'b'}${p.c}${p.e >= 0 && legal(p).some((m) => m.t === p.e && 'Pp'.includes(p.b[m.f])) ? p.e : ''}`;
  function bare(b) { // neither side can ever give mate
    const list = [...b].map((x, i) => [x, i]).filter(([x]) => x !== '.' && x !== 'K' && x !== 'k');
    if (!list.length) return true;
    if (list.length === 1) return 'BbNn'.includes(list[0][0]);
    const shade = ([, i]) => ((i >> 3) + i) & 1;
    return list.every(([x]) => 'Bb'.includes(x)) && new Set(list.map(shade)).size === 1;
  }
  /** Is it over? seen: how often each position has come up. */
  function ending(p, seen) {
    if (!legal(p).length) return inCheck(p) ? { win: p.w ? 'b' : 'w', why: 'Checkmate' } : { win: '', why: 'Stalemate' };
    if (bare(p.b)) return { win: '', why: 'Not enough pieces left' };
    if (p.h >= 100) return { win: '', why: 'Fifty moves without progress' };
    if (seen && Object.values(seen).some((x) => x >= 3)) return { win: '', why: 'The same position three times' };
    return null;
  }

  // ---------- the computer player ----------
  const VAL = { P: 100, N: 320, B: 330, R: 500, Q: 900, K: 0 };
  const mid = (s) => 3.5 - Math.max(Math.abs((s >> 3) - 3.5), Math.abs((s & 7) - 3.5));
  function score(p) {
    let v = 0;
    let heavy = 0;
    for (const x of p.b) if ('QqRr'.includes(x)) heavy++;
    for (let s = 0; s < 64; s++) {
      const x = p.b[s];
      if (x === '.') continue;
      const white = isW(x);
      const k = x.toUpperCase();
      const row = white ? 7 - (s >> 3) : s >> 3;
      let one = VAL[k];
      if (k === 'P') one += row * row * 2 + (row > 1 ? mid(s) * 6 : 0);
      else if (k === 'N') one += mid(s) * 14 - 20;
      else if (k === 'B') one += mid(s) * 6 + (row === 0 ? -14 : 0);
      else if (k === 'Q') one += mid(s) * 2;
      else if (k === 'R') one += row === 6 ? 22 : 0;
      else one += heavy > 2 ? (row === 0 ? 16 : -row * 16) + ((s & 7) > 5 || (s & 7) < 3 ? 18 : 0) : mid(s) * 10;
      v += white ? one : -one;
    }
    return p.w ? v : -v;
  }
  function think(p, { ms = 500, depth = 6, blunder = 0, random = Math.random, seen = {} } = {}) {
    const end = Date.now() + ms;
    let nodes = 0;
    const late = {};
    const sort = (q, list) => list.map((m) => { const v = q.b[m.t]; m.o = (v !== '.' ? 10 * VAL[v.toUpperCase()] + 1000 - VAL[q.b[m.f].toUpperCase()] / 10 : 0) + (m.q === 'q' ? 9000 : 0); return m; }).sort((a, b) => b.o - a.o);
    const search = (q, d, lo, hi, ply) => {
      if ((++nodes & 255) === 0 && Date.now() > end) throw late;
      if (q.h >= 100) return 0;
      const check = inCheck(q);
      if (check) d = Math.max(d, 1);
      if (d <= 0) {
        const still = score(q);
        if (still >= hi) return still;
        lo = Math.max(lo, still);
        if (ply > 14) return still;
      }
      let any = false;
      for (const m of sort(q, pseudo(q, d <= 0))) {
        const next = play(q, m);
        if (inCheck(next, q.w)) continue;
        any = true;
        const v = -search(next, d - 1, -hi, -lo, ply + 1);
        if (v > lo) lo = v;
        if (lo >= hi) break;
      }
      if (!any && d > 0) return check ? -100_000 + ply : 0;
      return lo;
    };
    let list = sort(p, legal(p));
    let best = list[0];
    if (random() < blunder) return list[Math.floor(random() * list.length)];
    try {
      for (let d = 1; d <= depth; d++) {
        const got = [];
        let lo = -200_000;
        for (const m of list) {
          const next = play(p, m);
          const v = (seen[key(next)] || 0) >= 2 ? 0 : -search(next, d - 1, -200_000, -lo + (d < 3 ? 12 : 0), 1);
          got.push({ m, v: v + (d < 3 ? random() * 10 : 0) });
          if (v > lo) lo = v;
        }
        got.sort((a, b) => b.v - a.v);
        best = got[0].m;
        list = got.map((g) => g.m);
        if (got[0].v > 90_000) break;
      }
    } catch (e) { if (e !== late) throw e; }
    return best;
  }
  return { START, legal, play, parse, text, san, fen, fromFen, inCheck, key, ending, think, name, sq, isW };
})();
