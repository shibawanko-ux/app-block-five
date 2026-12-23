// Board rules for the "pull everything" game (no physics here, so it stays easy to test).
// Values mirror wireframes/sling-play-mock.html and docs/requirements/2026-10-26_引っぱる操作の本体移行.md.

export type SPlayer = 'p1' | 'p2' | 'p3' | 'p4';
export const ALL_SP: SPlayer[] = ['p1', 'p2', 'p3', 'p4'];
/** A grey stone (3–4 players): nobody's, never counted for five in a row or the full-jar length; a bomb breaks it */
export const STONE = 'x' as const;
export type SCell = SPlayer | typeof STONE | null;
export const isPlayer = (v: SCell): v is SPlayer => !!v && v !== STONE;
export type SGrid = SCell[][];
export type BlastLevel = 1 | 2 | 3 | 4;

/** Columns grow with the players so a bigger table still has room (2: 10, 3: 11, 4: 12). Set before a board is made. */
export let COLS = 10;
export const colsFor = (players: number) => (players >= 4 ? 12 : players === 3 ? 11 : 10);
export function setCols(n: number) { COLS = n; }
export const ROWS = 10;
export const WIN_LEN = 5;
/** Gummies to throw for the next bomb: 5, then 7 after the first is used, then 9 (and 9 from then on) */
export const BOMB_STEPS = [5, 7, 9] as const;
export const bombNeed = (used: number) => BOMB_STEPS[Math.min(Math.max(0, used), BOMB_STEPS.length - 1)];

/** Stone heights per column for a 3–4 player jar: the bottom row full, about half the columns one higher
 *  (neighbours differ by one row at most). As a string of '1'/'2', one per column, so it can be sent as is. */
export function makeStones(cols: number, rnd: () => number = Math.random): string {
  const h = Array<number>(cols).fill(1), idx = Array.from({ length: cols }, (_, i) => i);
  for (let i = cols - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
  idx.slice(0, Math.round(cols / 2)).forEach(i => { h[i] = 2; });
  return h.join('');
}
export const validStones = (v: unknown, cols: number): v is string => typeof v === 'string' && v.length === cols && /^[12]+$/.test(v);
/** Puts the stones into an empty grid */
export function placeStones(grid: SGrid, stones: string) {
  for (let c = 0; c < stones.length && c < COLS; c++) for (let k = 0; k < Number(stones[c]); k++) grid[ROWS - 1 - k][c] = STONE;
}

export const NAME: Record<SPlayer, string> = { p1: 'ソーダ', p2: 'オレンジ', p3: 'メロン', p4: 'ピーチ' };
export const other = (p: SPlayer): SPlayer => (p === 'p1' ? 'p2' : 'p1');
/** Seat-order turn: the player after p among those playing */
export const nextOf = (players: SPlayer[], p: SPlayer): SPlayer => players[(players.indexOf(p) + 1) % players.length];
export const zeroBy = <T,>(v: T): Record<SPlayer, T> => ({ p1: v, p2: v, p3: v, p4: v });

export function emptyGrid(): SGrid {
  return Array.from({ length: ROWS }, () => Array<SCell>(COLS).fill(null));
}

export function topEmpty(grid: SGrid, c: number): number {
  for (let r = ROWS - 1; r >= 0; r--) if (!grid[r][c]) return r;
  return -1;
}

// ぽふ = only that cell; ドン and ドカッ reach one cell up/down/left/right; ドッカーン (gold band) reaches three
export const ARM_LEN: Record<BlastLevel, number> = { 1: 0, 2: 1, 3: 1, 4: 3 };
export const LEVEL_NAME: Record<BlastLevel, string> = { 1: 'ぽふ', 2: 'ドン', 3: 'ドカッ！', 4: 'ドッカーン！！' };
export const levelFromImpact = (impact: number): BlastLevel => (impact < 4.5 ? 1 : impact < 8.5 ? 2 : 3);

// Cells hit by a blast, clipped to the board
export function blastCells(level: BlastLevel, c: number, r: number): [number, number][] {
  const out: [number, number][] = [[r, c]];
  for (let k = 1; k <= ARM_LEN[level]; k++) out.push([r - k, c], [r + k, c], [r, c - k], [r, c + k]);
  return out.filter(([rr, cc]) => rr >= 0 && rr < ROWS && cc >= 0 && cc < COLS);
}

// Gummies above emptied cells drop down. Returns where each moved gummy came from ('row-col' → old row).
export function compact(grid: SGrid): Record<string, number> {
  const from: Record<string, number> = {};
  for (let c = 0; c < COLS; c++) {
    const st: [SPlayer | typeof STONE, number][] = [];
    for (let r = ROWS - 1; r >= 0; r--) { const p = grid[r][c]; if (p) st.push([p, r]); }   // stones fall like gummies
    for (let r = ROWS - 1; r >= 0; r--) {
      const it = st.shift();
      grid[r][c] = it ? it[0] : null;
      if (it && it[1] !== r) from[`${r}-${c}`] = it[1];
    }
  }
  return from;
}

// First five-in-a-row found for each player
export function findLines(grid: SGrid): Partial<Record<SPlayer, [number, number][]>> {
  const dirs = [[0, 1], [1, 0], [1, 1], [1, -1]] as const, found: Partial<Record<SPlayer, [number, number][]>> = {};
  for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) {
    const p = grid[r][c]; if (!isPlayer(p) || found[p]) continue;
    for (const [dr, dc] of dirs) {
      const cells: [number, number][] = [[r, c]];
      for (let k = 1; k < WIN_LEN; k++) {
        const rr = r + dr * k, cc = c + dc * k;
        if (rr < 0 || rr >= ROWS || cc < 0 || cc >= COLS || grid[rr][cc] !== p) break;
        cells.push([rr, cc]);
      }
      if (cells.length >= WIN_LEN) { found[p] = cells; break; }
    }
  }
  return found;
}

export interface TurnResult { winner: SPlayer | null; winners: SPlayer[]; cells: [number, number][] | null; draw: boolean; note: string; full?: boolean }

/** Lengths of every straight run of p (horizontal, vertical, both diagonals; each run counted once), longest first */
export function runLengths(grid: SGrid, p: SPlayer): number[] {
  const out: number[] = [];
  for (const [dr, dc] of [[0, 1], [1, 0], [1, 1], [1, -1]] as const) {
    for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) {
      if (grid[r][c] !== p) continue;
      const pr = r - dr, pc = c - dc;
      if (pr >= 0 && pr < ROWS && pc >= 0 && pc < COLS && grid[pr][pc] === p) continue;   // not the start of a run
      let n = 0;
      while (r + dr * n < ROWS && c + dc * n >= 0 && c + dc * n < COLS && grid[r + dr * n][c + dc * n] === p) n++;
      out.push(n);
    }
  }
  return out.sort((a, b) => b - a);
}

/** Full jar with 3–4 players: the longest run wins; a tie is settled by the second longest; still tied = all of them win */
export function fullJarWinners(grid: SGrid, players: SPlayer[]): SPlayer[] {
  const key = (p: SPlayer) => { const l = runLengths(grid, p); return [l[0] ?? 0, l[1] ?? 0]; };
  let best: SPlayer[] = [], bk = [-1, -1];
  for (const p of players) {
    const k = key(p);
    if (k[0] > bk[0] || (k[0] === bk[0] && k[1] > bk[1])) { best = [p]; bk = k; }
    else if (k[0] === bk[0] && k[1] === bk[1]) best.push(p);
  }
  return best;
}

// The thrower completing wins (also when others complete at the same time, only possible after a blast).
// Only others: self-destruct — with 3–4 players every one of them who completed wins.
// `players` = those still in the game (a player who left keeps their gummies, but they no longer count).
// `fullRule` = settle a full jar by the longest run: a game that started with 3–4 keeps it after someone leaves.
export function judge(grid: SGrid, thrower: SPlayer, players: SPlayer[] = ['p1', 'p2'], fullRule = players.length > 2): TurnResult {
  const lines = findLines(grid), others = players.filter(p => p !== thrower && lines[p]);
  if (lines[thrower] && players.includes(thrower)) {
    return { winner: thrower, winners: [thrower], cells: lines[thrower] ?? null, draw: false, note: others.length ? 'どうじに そろった → なげた人の かち' : '' };
  }
  if (others.length) {
    const cells = others.flatMap(p => lines[p] ?? []);
    return { winner: others[0], winners: others, cells, draw: false, note: 'じばく！' };
  }
  const full = grid[0].every(Boolean);
  if (full && fullRule && players.length > 1) {
    const ws = fullJarWinners(grid, players);
    return { winner: ws[0], winners: ws, cells: null, draw: false, note: ws.length === 1 ? 'いっぱい！ ながさ くらべ' : 'いっぱい！ おなじ ながさ', full: true };
  }
  return { winner: null, winners: [], cells: null, draw: full, note: '' };
}
