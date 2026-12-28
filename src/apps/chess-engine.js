// The stronger computer player, for every app that comes with Yinsi and plays chess.
// It thinks in the sealed process yinsi.run gives it, so the game itself never stops.
// The rules in chess-rules.js have the last word on the move it picks.
const ChessEngine = (() => {
  // Everything in here travels to that process as text: it may use nothing from outside.
  function engine() {
    // ---------- the board: 128 squares, those with & 0x88 are off it; a8 is 0, h1 is 119 ----------
    const P = 1; const N = 2; const B = 3; const R = 4; const Q = 5; const K = 6; // black ones have 8 added
    const board = new Uint8Array(128);
    const king = [0, 0];
    let side = 0; let castle = 0; let ep = -1; let half = 0; let lo = 0; let hi = 0;
    const DN = [-33, -31, -18, -14, 14, 18, 31, 33]; const DB = [-17, -15, 15, 17]; const DR = [-16, -1, 1, 16]; const DQ = [...DB, ...DR];
    const DIRS = [null, null, DN, DB, DR, DQ, DQ];
    let seed = 20261224;
    const rnd = () => { seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0; let t = Math.imul(seed ^ (seed >>> 12), 0x297a2d39); t ^= t >>> 15; return t | 0; };
    const Z1 = new Int32Array(16 * 128).map(rnd); const Z2 = new Int32Array(16 * 128).map(rnd); // the unused piece 0 holds castling, 7 en passant, 15 the side
    const KEEP = new Uint8Array(128).fill(15); // castling rights left once something moves from or to a square
    KEEP[112] = 13; KEEP[119] = 14; KEEP[116] = 12; KEEP[0] = 7; KEEP[7] = 11; KEEP[4] = 3;
    const state = (c, e) => { lo ^= Z1[c]; hi ^= Z2[c]; if (e >= 0) { lo ^= Z1[7 * 128 + e]; hi ^= Z2[7 * 128 + e]; } };
    const put = (pc, s) => { lo ^= Z1[pc * 128 + s]; hi ^= Z2[pc * 128 + s]; };

    function load(fen) {
      const [b, w, c, e, h] = fen.split(' ');
      board.fill(0); lo = 0; hi = 0;
      let s = 0;
      for (const x of b) {
        if (x === '/') s += 8;
        else if (x > '0' && x < '9') s += Number(x);
        else { const t = ' pnbrqk'.indexOf(x.toLowerCase()); const pc = x === x.toLowerCase() ? t + 8 : t; board[s] = pc; put(pc, s); if (t === K) king[pc >> 3] = s; s++; }
      }
      side = w === 'w' ? 0 : 1;
      castle = [...c].reduce((n, x) => n | ({ K: 1, Q: 2, k: 4, q: 8 }[x] || 0), 0);
      ep = e === '-' ? -1 : 'abcdefgh'.indexOf(e[0]) + (8 - Number(e[1])) * 16;
      half = Number(h) || 0;
      state(castle, ep);
      if (side) { lo ^= Z1[15 * 128]; hi ^= Z2[15 * 128]; }
    }

    function attacked(s, by) {
      const c = by << 3;
      const d = by ? -16 : 16; // where one of its pawns would stand
      if (!((s + d - 1) & 0x88) && board[s + d - 1] === c + P) return true;
      if (!((s + d + 1) & 0x88) && board[s + d + 1] === c + P) return true;
      for (let i = 0; i < 8; i++) { const t = s + DN[i]; if (!(t & 0x88) && board[t] === c + N) return true; }
      for (let i = 0; i < 8; i++) {
        const v = DQ[i]; const line = i < 4 ? B : R;
        let t = s + v;
        if (t & 0x88) continue;
        if (board[t] === c + K) return true;
        while (!(t & 0x88)) { const x = board[t]; if (x) { if (x === c + line || x === c + Q) return true; break; } t += v; }
      }
      return false;
    }

    // A move is one number: from, to, what a pawn becomes, and what is special about it (1 en passant, 2 castling, 3 two squares).
    const mv = (f, t, q, x) => f | (t << 7) | (q << 14) | (x << 17);
    const lists = Array.from({ length: 80 }, () => new Int32Array(256));
    function moves(ply, takes) {
      const list = lists[ply]; let n = 0;
      const me = side << 3; const foe = me ^ 8;
      for (let s = 0; s < 120; s++) {
        if (s & 0x88) { s += 7; continue; }
        const pc = board[s];
        if (!pc || (pc & 8) !== me) continue;
        const k = pc & 7;
        if (k === P) {
          const d = side ? 16 : -16; const row = s >> 4; const last = row === (side ? 6 : 1);
          let t = s + d;
          if (!board[t] && (!takes || last)) {
            if (last) for (let q = Q; q >= N; q--) list[n++] = mv(s, t, q, 0);
            else { list[n++] = mv(s, t, 0, 0); if (row === (side ? 1 : 6) && !board[t + d]) list[n++] = mv(s, t + d, 0, 3); }
          }
          for (let i = -1; i < 2; i += 2) {
            t = s + d + i;
            if (t & 0x88) continue;
            if (board[t] && (board[t] & 8) === foe) { if (last) for (let q = Q; q >= N; q--) list[n++] = mv(s, t, q, 0); else list[n++] = mv(s, t, 0, 0); } else if (t === ep) list[n++] = mv(s, t, 0, 1);
          }
          continue;
        }
        const dirs = DIRS[k];
        for (let i = 0; i < dirs.length; i++) {
          let t = s + dirs[i];
          while (!(t & 0x88)) {
            const x = board[t];
            if (x) { if ((x & 8) === foe) list[n++] = mv(s, t, 0, 0); break; }
            if (!takes) list[n++] = mv(s, t, 0, 0);
            if (k === N || k === K) break;
            t += dirs[i];
          }
        }
        if (k === K && !takes) {
          const c = side ? castle >> 2 : castle;
          if ((c & 1) && !board[s + 1] && !board[s + 2] && !attacked(s, side ^ 1) && !attacked(s + 1, side ^ 1)) list[n++] = mv(s, s + 2, 0, 2);
          if ((c & 2) && !board[s - 1] && !board[s - 2] && !board[s - 3] && !attacked(s, side ^ 1) && !attacked(s - 1, side ^ 1)) list[n++] = mv(s, s - 2, 0, 2);
        }
      }
      return n;
    }

    // What a move needs to be taken back, and every position since the start of the search.
    const undo = new Int32Array(80 * 6);
    const seenLo = new Int32Array(80); const seenHi = new Int32Array(80);
    /** Play it. False, and nothing changed, if it leaves the own king in check. */
    function play(m, ply) {
      const f = m & 127; const t = (m >> 7) & 127; const q = (m >> 14) & 7; const x = m >> 17;
      const pc = board[f]; const taken = x === 1 ? board[t + (side ? -16 : 16)] : board[t];
      const u = ply * 6;
      undo[u] = taken; undo[u + 1] = castle; undo[u + 2] = ep; undo[u + 3] = half; undo[u + 4] = lo; undo[u + 5] = hi;
      seenLo[ply] = lo; seenHi[ply] = hi;
      state(castle, ep);
      put(pc, f); board[f] = 0;
      if (taken) { const at = x === 1 ? t + (side ? -16 : 16) : t; put(taken, at); board[at] = 0; }
      const now = q ? q + (side << 3) : pc;
      board[t] = now; put(now, t);
      if ((pc & 7) === K) {
        king[side] = t;
        if (x === 2) { const a = t > f ? t + 1 : t - 2; const b = (f + t) >> 1; const r = board[a]; board[a] = 0; board[b] = r; put(r, a); put(r, b); }
      }
      castle &= KEEP[f] & KEEP[t];
      ep = x === 3 ? (f + t) >> 1 : -1;
      half = taken || (pc & 7) === P ? 0 : half + 1;
      state(castle, ep);
      lo ^= Z1[15 * 128]; hi ^= Z2[15 * 128];
      side ^= 1;
      if (attacked(king[side ^ 1], side)) { back(m, ply); return false; }
      return true;
    }
    function back(m, ply) {
      const f = m & 127; const t = (m >> 7) & 127; const x = m >> 17; const u = ply * 6;
      side ^= 1;
      const pc = (m >> 14) & 7 ? P + (side << 3) : board[t];
      board[f] = pc; board[t] = 0;
      if (undo[u]) board[x === 1 ? t + (side ? -16 : 16) : t] = undo[u];
      if ((pc & 7) === K) { king[side] = f; if (x === 2) { const a = t > f ? t + 1 : t - 2; const b = (f + t) >> 1; board[a] = board[b]; board[b] = 0; } }
      castle = undo[u + 1]; ep = undo[u + 2]; half = undo[u + 3]; lo = undo[u + 4]; hi = undo[u + 5];
    }

    // ---------- how good a position looks ----------
    const VAL = [0, 100, 325, 335, 500, 975, 0];
    const FULL = [0, 0, 1, 1, 2, 4, 0]; // how much of the middle game each piece stands for, 24 in all
    // Rows from the far side to the own one, left half: the right half mirrors it.
    const half8 = (t) => { const out = new Int16Array(128); t.trim().split(/\s+/).forEach((v, i) => { const r = i >> 2; const c = i & 3; out[r * 16 + c] = Number(v); out[r * 16 + 7 - c] = Number(v); }); return out; };
    const MID = [null, half8('0 0 0 0 60 70 70 80 15 20 30 42 4 6 12 27 -2 -2 6 22 2 -4 -6 2 2 8 6 -18 0 0 0 0'),
      half8('-60 -40 -30 -25 -35 -15 5 8 -25 8 18 25 -15 6 20 28 -18 4 16 24 -26 6 14 18 -36 -18 2 6 -50 -28 -24 -18'), half8('-20 -12 -12 -10 -10 4 2 2 -4 8 12 12 -2 10 12 20 0 10 14 20 4 14 12 12 2 16 10 6 -18 -8 -14 -6'),
      half8('6 8 10 12 14 20 22 24 -2 4 6 8 -6 0 2 6 -8 -2 0 4 -10 -2 0 4 -10 -2 2 6 -4 -2 6 12'), half8('-12 -4 2 4 -10 -14 0 2 -4 0 6 8 -6 -2 2 4 -4 0 2 2 -4 4 2 2 -10 0 6 6 -14 -10 -6 2'),
      half8('-40 -40 -50 -60 -40 -40 -50 -60 -40 -40 -50 -60 -36 -40 -50 -60 -28 -30 -40 -48 -14 -20 -30 -34 14 12 -8 -18 20 34 10 -4')];
    const END = [null, half8('0 0 0 0 110 105 100 95 62 58 52 48 30 26 22 18 14 12 8 6 6 6 4 4 6 6 6 6 0 0 0 0'), MID[2], MID[3], half8('8 8 8 8 10 12 12 12 6 6 6 6 4 4 4 4 0 0 0 0 -4 -4 -2 -2 -6 -6 -4 -4 -8 -4 -4 -2'), half8('-10 4 8 10 -6 10 16 20 -6 8 20 26 0 14 22 30 -4 10 18 26 -8 2 8 10 -14 -12 -8 -4 -20 -16 -12 -8'),
      half8('-50 -30 -20 -16 -20 -4 6 10 -8 12 20 24 -12 10 24 30 -16 4 20 28 -20 0 12 18 -28 -10 2 6 -52 -34 -22 -18')];
    const FREE = [0, 8, 12, 20, 38, 66, 110, 0]; // a pawn nobody can stop any more, by how far it is
    const REACH = [0, 0, 4, 5, 3, 1, 0]; // for each square a piece can go to
    const files = [new Uint8Array(10), new Uint8Array(10)]; // pawns per file, one empty file on each side
    const front = [new Uint8Array(10), new Uint8Array(10)]; // the pawn furthest back, for the other side to pass
    const pawnAt = new Uint8Array(16); const rookAt = new Uint8Array(20);
    let shake = 0; // a little chance, so it doesn't always play the same game
    function look() {
      let mid = 0; let end = 0; let full = 0; let pawns = 0; let rooks = 0;
      files[0].fill(0); files[1].fill(0); front[0].fill(0); front[1].fill(7);
      const pair = [0, 0];
      for (let s = 0; s < 120; s++) {
        if (s & 0x88) { s += 7; continue; }
        const pc = board[s];
        if (!pc) continue;
        const k = pc & 7; const c = pc >> 3; const at = c ? s ^ 0x70 : s;
        let a = VAL[k] + MID[k][at]; let b = VAL[k] + (k === P ? 12 : 0) + END[k][at];
        full += FULL[k];
        if (k === P) {
          const f = (s & 7) + 1; const r = s >> 4;
          files[c][f]++;
          if (c === 0) { if (r > front[0][f]) front[0][f] = r; } else if (r < front[1][f]) front[1][f] = r;
          pawnAt[pawns++] = s;
        } else if (k !== K) {
          if (k === B && ++pair[c] === 2) { a += 28; b += 44; }
          if (k === R) rookAt[rooks++] = s;
          let n = 0;
          const dirs = DIRS[k];
          for (let i = 0; i < dirs.length; i++) {
            let t = s + dirs[i];
            while (!(t & 0x88)) { const x = board[t]; if (x) { if ((x >> 3) !== c) n++; break; } n++; if (k === N) break; t += dirs[i]; }
          }
          a += (n - 5) * REACH[k]; b += (n - 5) * (REACH[k] + (k === R || k === Q ? 1 : 0));
        } else {
          // Pawns in front of a king that has gone to its corner.
          const f = s & 7; const d = c ? 16 : -16;
          if (f < 3 || f > 4) for (let i = -1; i < 2; i++) { const t = s + d + i; if (t & 0x88) continue; if (board[t] === (c << 3) + P) a += 12; else if (!((t + d) & 0x88) && board[t + d] === (c << 3) + P) a += 6; else a -= 10; }
        }
        if (c) { mid -= a; end -= b; } else { mid += a; end += b; }
      }
      for (let i = 0; i < pawns; i++) {
        const s = pawnAt[i]; const c = board[s] >> 3; const f = (s & 7) + 1; const r = s >> 4;
        let a = 0; let b = 0;
        if (files[c][f] > 1) { a -= 7; b -= 14; }
        if (!files[c][f - 1] && !files[c][f + 1]) { a -= 12; b -= 12; }
        const o = c ^ 1;
        let free = true;
        for (let g = f - 1; g <= f + 1; g++) if (files[o][g] && (c === 0 ? front[1][g] < r : front[0][g] > r)) { free = false; break; }
        if (free) {
          const far = c ? r : 7 - r;
          a += FREE[far] >> 1; b += FREE[far];
          const stop = s + (c ? 16 : -16);
          if (board[stop]) b -= FREE[far] >> 1;
          b += (Math.max(Math.abs((king[o] >> 4) - (stop >> 4)), Math.abs((king[o] & 7) - (stop & 7))) - Math.max(Math.abs((king[c] >> 4) - (stop >> 4)), Math.abs((king[c] & 7) - (stop & 7)))) * far * 2;
        }
        if (c) { mid -= a; end -= b; } else { mid += a; end += b; }
      }
      for (let i = 0; i < rooks; i++) { const s = rookAt[i]; const c = board[s] >> 3; const f = (s & 7) + 1; if (!files[c][f]) { const v = files[c ^ 1][f] ? 12 : 24; mid += c ? -v : v; end += c ? -8 : 8; } }
      if (full > 24) full = 24;
      let v = Math.round((mid * full + end * (24 - full)) / 24);
      if (!pawns && Math.abs(v) < 400) v >>= 2; // hardly to be won
      v = side ? -v : v;
      return v + 10 + (shake ? ((lo ^ shake) & 7) - 3 : 0);
    }

    // ---------- looking ahead ----------
    const SIZE = 1 << 19;
    const tKey = new Int32Array(SIZE); const tMove = new Int32Array(SIZE); const tVal = new Int16Array(SIZE); const tInfo = new Int8Array(SIZE); const tKind = new Uint8Array(SIZE); // 1 exact, 2 at least, 3 at most
    const MATE = 30000;
    const killers = new Int32Array(160); const past = new Int32Array(16 * 128);
    const marks = Array.from({ length: 80 }, () => new Int32Array(256));
    const late = {};
    let nodes = 0; let stopAt = 0;
    const tick = () => { if ((++nodes & 1023) === 0 && Date.now() > stopAt) throw late; };
    function rate(ply, n, best) {
      const list = lists[ply]; const mark = marks[ply];
      for (let i = 0; i < n; i++) {
        const m = list[i]; const to = (m >> 7) & 127; const taken = board[to]; const q = (m >> 14) & 7;
        mark[i] = m === best ? 1e9 : taken || (m >> 17) === 1 ? 1e8 + VAL[taken & 7 || P] * 16 - VAL[board[m & 127] & 7] + (q === Q ? 9000 : 0)
          : q === Q ? 1e8 : m === killers[ply * 2] ? 9e7 : m === killers[ply * 2 + 1] ? 8e7 : past[board[m & 127] * 128 + to];
      }
    }
    function next(ply, i, n) { // the most promising of those left
      const list = lists[ply]; const mark = marks[ply];
      let b = i;
      for (let j = i + 1; j < n; j++) if (mark[j] > mark[b]) b = j;
      if (b !== i) { const a = list[i]; list[i] = list[b]; list[b] = a; const c = mark[i]; mark[i] = mark[b]; mark[b] = c; }
      return list[i];
    }
    function calm(a, b, ply) { // only captures, until nothing hangs
      tick();
      const still = look();
      if (still >= b || ply > 76) return still;
      if (still > a) a = still;
      let best = still;
      const n = moves(ply, true);
      rate(ply, n, 0);
      for (let i = 0; i < n; i++) {
        const m = next(ply, i, n);
        if (still + VAL[board[(m >> 7) & 127] & 7] + 200 + ((m >> 14) & 7 ? 800 : 0) < a) continue; // can't make up for it
        if (!play(m, ply)) continue;
        const v = -calm(-b, -a, ply + 1);
        back(m, ply);
        if (v > best) { best = v; if (v > a) { a = v; if (v >= b) return v; } }
      }
      return best;
    }
    function search(d, a, b, ply, skipped) {
      const check = attacked(king[side], side ^ 1);
      if (check) d++;
      if (d <= 0) return calm(a, b, ply);
      tick();
      if (half >= 100) return 0;
      for (let i = ply - 2; i >= 0 && i >= ply - half; i -= 2) if (seenLo[i] === lo && seenHi[i] === hi) return 0;
      if (ply > 70) return look();
      const wide = b - a > 1;
      const at = lo & (SIZE - 1);
      let hint = 0;
      if (tKey[at] === hi && tKind[at]) {
        hint = tMove[at];
        if (tInfo[at] >= d && !wide) {
          let v = tVal[at];
          if (v > MATE - 200) v -= ply; else if (v < 200 - MATE) v += ply;
          const kind = tKind[at];
          if (kind === 1 || (kind === 2 && v >= b) || (kind === 3 && v <= a)) return v;
        }
      }
      const now = check ? 0 : look();
      if (!wide && !check && Math.abs(b) < MATE - 200) {
        if (d <= 5 && now - 90 * d >= b) return now;
        if (d >= 3 && !skipped && now >= b && strong()) { // even passing the turn holds: no need to look closely
          const e = ep; const h = half; const l0 = lo; const h0 = hi;
          seenLo[ply] = lo; seenHi[ply] = hi;
          state(castle, ep); ep = -1; state(castle, ep); lo ^= Z1[15 * 128]; hi ^= Z2[15 * 128]; side ^= 1; half = 0;
          const v = -search(d - 3 - (d >> 2), -b, 1 - b, ply + 1, true);
          side ^= 1; ep = e; half = h; lo = l0; hi = h0;
          if (v >= b) return v > MATE - 200 ? b : v;
        }
      }
      const n = moves(ply, false);
      rate(ply, n, hint);
      let best = -MATE; let pick = 0; const from = a; let tried = 0;
      for (let i = 0; i < n; i++) {
        const m = next(ply, i, n);
        const quiet = !board[(m >> 7) & 127] && !((m >> 14) & 7) && (m >> 17) !== 1;
        if (quiet && tried && !wide && !check && best > 200 - MATE && ((d <= 3 && tried > 6 + d * d * 3) || (d <= 4 && now + 110 * d + 60 <= a))) continue;
        if (!play(m, ply)) continue;
        tried++;
        let v;
        if (tried === 1) v = -search(d - 1, -b, -a, ply + 1, false);
        else {
          let less = 0;
          if (d >= 3 && tried > 3 && quiet && !check) { less = 1 + (tried > 10 ? 1 : 0) + (d > 6 ? 1 : 0) - (wide ? 1 : 0); if (less > d - 2) less = d - 2; if (less < 0) less = 0; }
          v = -search(d - 1 - less, -a - 1, -a, ply + 1, false);
          if (v > a && less) v = -search(d - 1, -a - 1, -a, ply + 1, false);
          if (v > a && v < b) v = -search(d - 1, -b, -a, ply + 1, false);
        }
        back(m, ply);
        if (v > best) {
          best = v; pick = m;
          if (v > a) a = v;
          if (v >= b) {
            if (quiet) { if (killers[ply * 2] !== m) { killers[ply * 2 + 1] = killers[ply * 2]; killers[ply * 2] = m; } const h = board[m & 127] * 128 + ((m >> 7) & 127); past[h] = Math.min(7e7, past[h] + d * d); }
            break;
          }
        }
      }
      if (!tried) return check ? ply - MATE : 0;
      tKey[at] = hi; tMove[at] = pick; tInfo[at] = d; tKind[at] = best >= b ? 2 : best > from ? 1 : 3;
      tVal[at] = best > MATE - 200 ? best + ply : best < 200 - MATE ? best - ply : best;
      return best;
    }
    const strong = () => { for (let s = 0; s < 120; s++) { if (s & 0x88) { s += 7; continue; } const x = board[s]; if (x && (x >> 3) === side && (x & 7) > P && (x & 7) < K) return true; } return false; };

    const name = (s) => 'abcdefgh'[s & 7] + (8 - (s >> 4));
    const text = (m) => name(m & 127) + name((m >> 7) & 127) + ['', '', 'n', 'b', 'r', 'q'][(m >> 14) & 7];
    /** draws: moves that would bring a position up for the third time. */
    function think({ fen, ms = 1000, depth = 40, draws = [], luck = 0 }) {
      load(fen);
      stopAt = Date.now() + ms; nodes = 0; shake = luck | 0;
      tKind.fill(0); past.fill(0); killers.fill(0);
      let n = moves(0, false);
      let list = [];
      for (let i = 0; i < n; i++) if (play(lists[0][i], 0)) { back(lists[0][i], 0); list.push(lists[0][i]); }
      let best = list[0]; let score = 0; let done = 0;
      rate(0, n, 0);
      const first = new Map(Array.from(lists[0].subarray(0, n), (m, i) => [m, marks[0][i]]));
      list.sort((x, y) => first.get(y) - first.get(x));
      try {
        for (let d = 1; d <= depth && list.length > 1; d++) {
          let a = -MATE; let top = 0;
          for (let i = 0; i < list.length; i++) {
            const m = list[i];
            let v;
            if (draws.includes(text(m))) v = 0;
            else {
              play(m, 0);
              if (i === 0) v = -search(d - 1, -MATE, MATE, 1, false);
              else { v = -search(d - 1, -a - 1, -a, 1, false); if (v > a) v = -search(d - 1, -MATE, -a, 1, false); }
              back(m, 0);
            }
            if (v > a) { a = v; top = m; best = m; score = v; }
          }
          list = [top, ...list.filter((m) => m !== top)];
          done = d;
          if (a > MATE - 200 || a < 200 - MATE) break;
          if (Date.now() > stopAt - ms * 0.45) break; // the next step wouldn't be finished
        }
      } catch (e) { if (e !== late) throw e; }
      return { move: best ? text(best) : '', depth: done, score, nodes };
    }
    function count(fen, d) { // how many positions there are d moves on: to check it against the rules
      load(fen);
      const go = (ply) => { let sum = 0; const n = moves(ply, false); for (let i = 0; i < n; i++) { const m = lists[ply][i]; const l = lo; const h = hi; if (!play(m, ply)) continue; sum += ply + 1 === d ? 1 : go(ply + 1); back(m, ply); if (lo !== l || hi !== h) throw new Error('not taken back'); } return sum; };
      return go(0);
    }
    return { think, count, look: (fen) => { load(fen); return look(); } };
  }

  const code = `const solve = (${String(engine).replace(/^\s+(\/\/.*)?/gm, '')})().think;`; // without indents: there is a limit
  /**
   * The move for a position, as a move of Chess. run is yinsi.run.
   * blunder: how often it just plays anything; seen: positions that came up before.
   */
  async function pick(run, pos, { ms = 1000, depth = 40, blunder = 0, random = Math.random, seen = {} } = {}) {
    const list = Chess.legal(pos);
    if (list.length < 2) return list[0];
    if (random() < blunder) return list[Math.floor(random() * list.length)];
    const draws = list.filter((m) => (seen[Chess.key(Chess.play(pos, m))] || 0) >= 2).map(Chess.text);
    const [r] = await run(code, [{ fen: Chess.fen(pos), ms, depth, draws, luck: 1 + Math.floor(random() * 1e9) }]).catch(() => [{}]);
    return (r.value && Chess.parse(pos, r.value.move)) || Chess.think(pos, { ms: 200, depth: 2, random, seen }); // never without a move
  }
  return { pick, engine, code };
})();
