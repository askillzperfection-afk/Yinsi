// The code duel's tasks. Each has a right answer (ref), inputs made from a seed,
// and three real solutions for the built-in rivals: weak (misses something),
// plain (right, at ordinary length) and tight (right and short).
const Tasks = (() => {
  const int = (r, a, b) => a + Math.floor(r() * (b - a + 1));
  const pick = (r, l) => l[Math.floor(r() * l.length)];
  const list = (n, f) => Array.from({ length: n }, (_, i) => f(i));
  const word = (r, n, abc = 'abcdefghij') => list(n, () => pick(r, abc)).join('');
  const T = [
    {
      id: 'words', title: 'Turn the words around', text: 'x is a text of words with one or more spaces between them, and maybe spaces at the ends. Give the words in reverse order with exactly one space between them and none at the ends.',
      gen: (r) => ['one two three', '  hello   world ', 'single', ...list(7, () => list(int(r, 2, 6), () => word(r, int(r, 1, 6))).join(' '.repeat(int(r, 1, 3))) + ' '.repeat(int(r, 0, 2)))],
      ref: (x) => x.trim().split(/ +/).reverse().join(' '),
      weak: 'function solve(x) {\n  return x.split(" ").reverse().join(" ");\n}',
      plain: 'function solve(x) {\n  const words = x.split(" ").filter((word) => word.length > 0);\n  words.reverse();\n  return words.join(" ");\n}',
      tight: 'solve=x=>x.trim().split(/ +/).reverse().join` `',
    }, {
      id: 'roman', title: 'Roman numerals', text: 'x is a whole number from 1 to 3999. Give it as a Roman numeral, such as 14 -> "XIV".',
      gen: (r) => [14, 2026, 4, 9, 40, 1994, 3999, ...list(3, () => int(r, 1, 3999))],
      ref: (x) => { let s = ''; for (const [n, t] of [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']]) while (x >= n) { s += t; x -= n; } return s; },
      weak: 'function solve(x) {\n  let s = "";\n  for (const [n, t] of [[1000, "M"], [500, "D"], [100, "C"], [50, "L"], [10, "X"], [5, "V"], [1, "I"]]) {\n    while (x >= n) { s += t; x -= n; }\n  }\n  return s;\n}',
      plain: 'function solve(x) {\n  const table = [[1000, "M"], [900, "CM"], [500, "D"], [400, "CD"], [100, "C"], [90, "XC"], [50, "L"], [40, "XL"], [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"]];\n  let s = "";\n  for (const [n, t] of table) {\n    while (x >= n) { s += t; x -= n; }\n  }\n  return s;\n}',
      tight: 'solve=x=>"M1000CM900D500CD400C100XC90L50XL40X10IX9V5IV4I1".replace(/(\\D+)(\\d+)/g,(_,t,n)=>{for(_="";x>=n;x-=n)_+=t;return _})',
    }, {
      id: 'brackets', title: 'Balanced brackets', text: 'x is a text made only of the characters ()[]{}. Give true if every bracket is closed by the right kind in the right order, otherwise false. An empty text is true.',
      gen: (r) => ['([]{})', '([)]', '', ')(', '((', ...list(5, () => { let s = ''; for (let i = 0; i < int(r, 2, 6); i++) { const p = pick(r, ['()', '[]', '{}']); s = r() < .5 ? s + p : p[0] + s + p[1]; } return r() < .4 ? s.slice(1) : s; })],
      ref: (x) => { let n; do { n = x.length; x = x.replace(/\(\)|\[\]|\{\}/g, ''); } while (x.length < n); return !x; },
      weak: 'function solve(x) {\n  const count = (c) => x.split(c).length;\n  return count("(") === count(")") && count("[") === count("]") && count("{") === count("}");\n}',
      plain: 'function solve(x) {\n  const stack = [];\n  const pairs = { ")": "(", "]": "[", "}": "{" };\n  for (const c of x) {\n    if (pairs[c]) {\n      if (stack.pop() !== pairs[c]) return false;\n    } else stack.push(c);\n  }\n  return stack.length === 0;\n}',
      tight: 'solve=x=>x==(x=x.replace(/\\(\\)|\\[]|{}/,""))?!x:solve(x)',
    }, {
      id: 'runs', title: 'Shorten repeats', text: 'x is a text of small letters. Replace every run of two or more of the same letter by the letter and the length of the run. A single letter stays as it is: "aaabcc" -> "a3bc2".',
      gen: (r) => ['aaabcc', 'abc', 'a', 'zzzzzzzzzzzz', ...list(6, () => list(int(r, 2, 6), () => pick(r, 'abcd').repeat(int(r, 1, 5))).join(''))],
      ref: (x) => x.replace(/(.)\1+/g, (m, c) => c + m.length),
      weak: 'function solve(x) {\n  return x.replace(/(.)\\1*/g, (m, c) => c + m.length);\n}',
      plain: 'function solve(x) {\n  let out = "";\n  let i = 0;\n  while (i < x.length) {\n    let n = 1;\n    while (x[i + n] === x[i]) n++;\n    out += x[i] + (n > 1 ? n : "");\n    i += n;\n  }\n  return out;\n}',
      tight: 'solve=x=>x.replace(/(.)\\1+/g,(m,c)=>c+m.length)',
    }, {
      id: 'second', title: 'Second largest', text: 'x is a list of whole numbers. Give the second largest different value, or null if there is none: [5,5,3] -> 3.',
      gen: (r) => [[5, 5, 3], [10, 9, 100], [7], [4, 4, 4], [-5, -20, -3], ...list(5, () => list(int(r, 2, 9), () => int(r, -30, 120)))],
      ref: (x) => { const l = [...new Set(x)].sort((a, b) => b - a); return l.length > 1 ? l[1] : null; },
      weak: 'function solve(x) {\n  return x.sort().reverse()[1];\n}',
      plain: 'function solve(x) {\n  const values = [...new Set(x)];\n  values.sort((a, b) => b - a);\n  return values.length > 1 ? values[1] : null;\n}',
      tight: 'solve=x=>[...new Set(x)].sort((a,b)=>b-a)[1]??null',
    }, {
      id: 'merge', title: 'Merge the ranges', text: 'x is a list of ranges [from, to], in any order. Join the ones that overlap or touch at an end, and give the result sorted: [[5,8],[1,3],[2,5]] -> [[1,8]].',
      gen: (r) => [[[5, 8], [1, 3], [2, 5]], [[1, 2], [4, 6]], [], [[1, 10], [2, 3]], [[8, 9], [1, 2]], ...list(5, () => list(int(r, 2, 7), () => { const a = int(r, 0, 40); return [a, a + int(r, 1, 9)]; }))],
      ref: (x) => { const o = []; for (const [a, b] of x.map((y) => [...y]).sort((p, q) => p[0] - q[0])) { const l = o[o.length - 1]; if (l && a <= l[1]) l[1] = Math.max(l[1], b); else o.push([a, b]); } return o; },
      weak: 'function solve(x) {\n  const out = [];\n  for (const [a, b] of x) {\n    const last = out[out.length - 1];\n    if (last && a <= last[1]) last[1] = b;\n    else out.push([a, b]);\n  }\n  return out;\n}',
      plain: 'function solve(x) {\n  const sorted = x.slice().sort((p, q) => p[0] - q[0]);\n  const out = [];\n  for (const [a, b] of sorted) {\n    const last = out[out.length - 1];\n    if (last && a <= last[1]) last[1] = Math.max(last[1], b);\n    else out.push([a, b]);\n  }\n  return out;\n}',
      tight: 'solve=(x,l=[])=>x.sort((a,b)=>a[0]-b[0]).filter(r=>r[0]<=l[1]?(l[1]=Math.max(l[1],r[1]),0):l=r)',
    }, {
      id: 'anagrams', title: 'Count the anagram groups', text: 'x is a list of words. Words belong together when they use the same letters equally often, whatever the case. Give the number of groups: ["Tea","eat","ate","tan"] -> 2.',
      gen: (r) => [['Tea', 'eat', 'ate', 'tan'], ['a'], [], ['aab', 'abb'], ['Listen', 'Silent', 'enlist'], ...list(5, () => list(int(r, 3, 9), () => { const w = word(r, int(r, 2, 3), 'abc'); return r() < .3 ? w.toUpperCase() : w; }))],
      ref: (x) => new Set(x.map((w) => [...w.toLowerCase()].sort().join(''))).size,
      weak: 'function solve(x) {\n  return new Set(x.map((w) => w.split("").sort().join(""))).size;\n}',
      plain: 'function solve(x) {\n  const groups = new Set();\n  for (const word of x) {\n    const key = word.toLowerCase().split("").sort().join("");\n    groups.add(key);\n  }\n  return groups.size;\n}',
      tight: 'solve=x=>new Set(x.map(w=>[...w.toLowerCase()].sort()+"")).size',
    }, {
      id: 'spiral', title: 'Walk the spiral', text: 'x is a grid of numbers (a list of rows, all equally long, at least 1 by 1). Give its numbers as a list, starting top left and going clockwise inwards: [[1,2],[3,4]] -> [1,2,4,3].',
      gen: (r) => [[[1, 2], [3, 4]], [[1, 2, 3], [4, 5, 6], [7, 8, 9]], [[7]], [[1, 2, 3]], [[1], [2], [3]], ...list(5, () => { const w = int(r, 2, 5); return list(int(r, 3, 5), () => list(w, () => int(r, 0, 99))); })],
      ref: (x) => { const o = []; let g = x.map((y) => [...y]); while (g.length) { o.push(...g.shift()); g = g.length ? g[0].map((_, i) => g.map((row) => row[i])).reverse() : []; } return o; },
      weak: 'function solve(x) {\n  const h = x.length, w = x[0].length, out = [];\n  for (let i = 0; i < w; i++) out.push(x[0][i]);\n  for (let i = 1; i < h; i++) out.push(x[i][w - 1]);\n  for (let i = w - 2; i >= 0; i--) out.push(x[h - 1][i]);\n  for (let i = h - 2; i > 0; i--) out.push(x[i][0]);\n  return out;\n}',
      plain: 'function solve(x) {\n  const out = [];\n  let top = 0, bottom = x.length - 1, left = 0, right = x[0].length - 1;\n  while (top <= bottom && left <= right) {\n    for (let i = left; i <= right; i++) out.push(x[top][i]);\n    top++;\n    for (let i = top; i <= bottom; i++) out.push(x[i][right]);\n    right--;\n    if (top <= bottom) for (let i = right; i >= left; i--) out.push(x[bottom][i]);\n    bottom--;\n    if (left <= right) for (let i = bottom; i >= top; i--) out.push(x[i][left]);\n    left++;\n  }\n  return out;\n}',
      tight: 'solve=([a,...b])=>a?[...a,...solve(a.map((_,i)=>b.map(r=>r[i])).filter(r=>r+""||r[0]+1).reverse())]:[]',
    }, {
      id: 'digits', title: 'Sum to one digit', text: 'x is a whole number, 0 or more. Add up its digits, and do that again with the result until one digit is left: 9875 -> 29 -> 11 -> 2.',
      gen: (r) => [9875, 0, 7, 9, 18, 199, ...list(4, () => int(r, 1000, 9_999_999))],
      ref: (x) => (x ? 1 + ((x - 1) % 9) : 0),
      weak: 'function solve(x) {\n  return String(x).split("").reduce((a, b) => a + Number(b), 0);\n}',
      plain: 'function solve(x) {\n  while (x > 9) {\n    x = String(x).split("").reduce((sum, digit) => sum + Number(digit), 0);\n  }\n  return x;\n}',
      tight: 'solve=x=>x&&--x%9+1',
    }, {
      id: 'unique', title: 'Longest stretch without repeats', text: 'x is a text. Give the length of its longest stretch in which no character comes twice: "abcab" -> 3.',
      gen: (r) => ['abcab', 'aaaa', '', 'dvdf', 'abba', ...list(5, () => word(r, int(r, 6, 24), 'abcdefg'))],
      ref: (x) => { let best = 0; for (let i = 0; i < x.length; i++) { const s = new Set(); let j = i; while (j < x.length && !s.has(x[j])) s.add(x[j++]); best = Math.max(best, j - i); } return best; },
      weak: 'function solve(x) {\n  let best = 0, now = "";\n  for (const c of x) {\n    if (now.includes(c)) now = c;\n    else now += c;\n    best = Math.max(best, now.length);\n  }\n  return best;\n}',
      plain: 'function solve(x) {\n  let best = 0;\n  let start = 0;\n  const seen = new Map();\n  for (let i = 0; i < x.length; i++) {\n    if (seen.has(x[i]) && seen.get(x[i]) >= start) start = seen.get(x[i]) + 1;\n    seen.set(x[i], i);\n    best = Math.max(best, i - start + 1);\n  }\n  return best;\n}',
      tight: 'solve=(x,w="",m=0)=>{for(c of x)w=w.slice(w.indexOf(c)+1)+c,m=Math.max(m,w.length);return m}',
    }, {
      id: 'gap', title: 'The longest gap of zeros', text: 'x is a whole number above 0. Write it in binary and give the length of the longest run of zeros that has a 1 on both sides, or 0 if there is none: 41 is 101001 -> 2.',
      gen: (r) => [41, 8, 1, 1041, 15, ...list(5, () => int(r, 16, 1_000_000)), ].map((v, i) => (i === 9 ? v * 32 : v)),
      ref: (x) => Math.max(...x.toString(2).replace(/0+$/, '').split('1').map((s) => s.length)),
      weak: 'function solve(x) {\n  return Math.max(...x.toString(2).split("1").map((s) => s.length));\n}',
      plain: 'function solve(x) {\n  let best = 0;\n  let gap = -1;\n  for (const bit of x.toString(2)) {\n    if (bit === "1") {\n      if (gap > best) best = gap;\n      gap = 0;\n    } else gap++;\n  }\n  return best;\n}',
      tight: 'solve=x=>x.toString(2).split`1`.slice(0,-1).sort().pop().length',
    }, {
      id: 'mines', title: 'Count the mines around', text: 'x is a list of equally long texts, a grid of "*" (mine) and "." (empty). Give the same grid with every "." replaced by the number of mines in the up to 8 squares around it: ["*.",".."] -> ["*1","11"].',
      gen: (r) => [['*.', '..'], ['...', '.*.', '...'], ['.'], ['*.*'], ...list(6, () => { const w = int(r, 3, 6); return list(int(r, 3, 5), () => list(w, () => (r() < .3 ? '*' : '.')).join('')); })],
      ref: (x) => x.map((row, y) => [...row].map((c, i) => { if (c === '*') return c; let n = 0; for (let a = -1; a < 2; a++) for (let b = -1; b < 2; b++) if (x[y + a] && x[y + a][i + b] === '*') n++; return n; }).join('')),
      weak: 'function solve(x) {\n  const at = (y, i) => (x[y] && x[y][i] === "*" ? 1 : 0);\n  return x.map((row, y) => row.split("").map((c, i) => (c === "*" ? c : at(y - 1, i) + at(y + 1, i) + at(y, i - 1) + at(y, i + 1))).join(""));\n}',
      plain: 'function solve(x) {\n  return x.map((row, y) => row.split("").map((c, i) => {\n    if (c === "*") return c;\n    let count = 0;\n    for (let dy = -1; dy <= 1; dy++) {\n      for (let dx = -1; dx <= 1; dx++) {\n        if (x[y + dy] && x[y + dy][i + dx] === "*") count++;\n      }\n    }\n    return count;\n  }).join(""));\n}',
      tight: 'solve=x=>x.map((r,y)=>r.replace(/\\./g,(_,i)=>[y-1,y,y+1].map(k=>(x[k]||"").slice(i&&i-1,i+2)).join``.split`*`.length-1))',
    }, {
      id: 'coins', title: 'The fewest coins', text: 'There are coins of 1, 3 and 4. x is an amount, 0 or more. Give the smallest number of coins that adds up to it: 6 -> 2 (3 and 3).',
      gen: (r) => [6, 5, 0, 1, 2, 10, 14, ...list(3, () => int(r, 15, 200))],
      ref: (x) => { const d = [0]; for (let i = 1; i <= x; i++) d[i] = 1 + Math.min(...[1, 3, 4].filter((c) => c <= i).map((c) => d[i - c])); return d[x]; },
      weak: 'function solve(x) {\n  let n = 0;\n  for (const c of [4, 3, 1]) {\n    n += Math.floor(x / c);\n    x %= c;\n  }\n  return n;\n}',
      plain: 'function solve(x) {\n  const fewest = [0];\n  for (let i = 1; i <= x; i++) {\n    fewest[i] = Infinity;\n    for (const coin of [1, 3, 4]) {\n      if (coin <= i) fewest[i] = Math.min(fewest[i], fewest[i - coin] + 1);\n    }\n  }\n  return fewest[x];\n}',
      tight: 'solve=x=>x==2?2:Math.ceil(x/4)',
    },
  ];
  return { list: T, by: Object.fromEntries(T.map((t) => [t.id, t])) };
})();
