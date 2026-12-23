// Canvas drawing helpers shared by the board and the overlay (DESIGN.md §4).
import { COLORS } from '../theme';
import { STONE, type SPlayer } from './rules';

export const TONE: Record<SPlayer, { light: string; base: string; deep: string }> = { p1: COLORS.p1, p2: COLORS.p2, p3: COLORS.p3, p4: COLORS.p4 };

export function rr(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath(); ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}

export function starPoints(R: number, r: number): [number, number][] {
  const pts: [number, number][] = [];
  for (let i = 0; i < 10; i++) { const a = -Math.PI / 2 + i * Math.PI / 5, d = i % 2 ? r : R; pts.push([Math.cos(a) * d, Math.sin(a) * d]); }
  return pts;
}

// SVG path of the ☆ mark for DOM chips (viewBox -1..1)
export function starPath(R: number, r: number) {
  return 'M' + starPoints(R, r).map(([x, y]) => `${x.toFixed(3)} ${y.toFixed(3)}`).join('L') + 'Z';
}

// Mark strokes (○ ☆ △ ♡: different outlines, so colour is never the only cue — DESIGN.md §7).
// All four: a white line with a thin dark edge outside, 7.4% of the cell (2 px at least) — 2026-12-23 requirement A1.
export const MARK_INK: Record<SPlayer, string> = { p1: '#fff', p2: '#fff', p3: '#fff', p4: '#fff' };
export const MARK_EDGE = 'rgba(0,0,0,0.35)';
export const markWidth = (s: number) => Math.max(2, s * 0.074);
// △ and ♡ as paths centred on 0,0 with radius 1 (canvas and SVG share them)
export const TRI_PTS: [number, number][] = [[0, -0.95], [0.9, 0.7], [-0.9, 0.7]];
export function heartPath(ctx: CanvasRenderingContext2D | Path2D, cx: number, cy: number, s: number) {
  ctx.moveTo(cx, cy + 0.85 * s);
  ctx.bezierCurveTo(cx - 1.2 * s, cy + 0.05 * s, cx - 0.85 * s, cy - 0.95 * s, cx, cy - 0.35 * s);
  ctx.bezierCurveTo(cx + 0.85 * s, cy - 0.95 * s, cx + 1.2 * s, cy + 0.05 * s, cx, cy + 0.85 * s);
}
export const HEART_SVG = 'M0 0.85C-1.2 0.05 -0.85 -0.95 0 -0.35C0.85 -0.95 1.2 0.05 0 0.85Z';

// Gummy block: gradient + dark lower rim + white upper rim + gloss, and the player's mark (○ / ☆)
export function gummy(ctx: CanvasRenderingContext2D, x: number, y: number, s: number, p: SPlayer, a = 1) {
  const t = TONE[p]; ctx.save(); ctx.globalAlpha = a;
  const g = ctx.createLinearGradient(x, y, x + s * 0.35, y + s); g.addColorStop(0, t.light); g.addColorStop(0.55, t.base); g.addColorStop(1, t.deep);
  ctx.fillStyle = g; rr(ctx, x, y, s, s, s * 0.3); ctx.fill();
  ctx.save(); rr(ctx, x, y, s, s, s * 0.3); ctx.clip();
  ctx.fillStyle = 'rgba(0,0,0,0.22)'; ctx.fillRect(x, y + s * 0.88, s, s);
  ctx.fillStyle = 'rgba(255,255,255,0.35)'; ctx.fillRect(x, y, s, s * 0.08); ctx.restore();
  ctx.fillStyle = 'rgba(255,255,255,0.55)'; rr(ctx, x + s * 0.18, y + s * 0.12, s * 0.34, s * 0.18, s * 0.09); ctx.fill();
  const cx = x + s / 2, cy = y + s / 2, w = markWidth(s);
  ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.beginPath();
  if (p === 'p1') ctx.arc(cx, cy, s * 0.19, 0, 7);
  else if (p === 'p3') {
    TRI_PTS.forEach(([px, py], i) => (i ? ctx.lineTo(cx + px * s * 0.22, cy + py * s * 0.22 + s * 0.02) : ctx.moveTo(cx + px * s * 0.22, cy + py * s * 0.22 + s * 0.02)));
    ctx.closePath();
  } else if (p === 'p4') { heartPath(ctx, cx, cy + s * 0.02, s * 0.21); ctx.closePath(); }
  else {
    starPoints(s * 0.24, s * 0.105).forEach(([px, py], i) => (i ? ctx.lineTo(cx + px, cy + py + s * 0.02) : ctx.moveTo(cx + px, cy + py + s * 0.02)));
    ctx.closePath();
  }
  ctx.strokeStyle = MARK_EDGE; ctx.lineWidth = w + 2; ctx.stroke();   // the dark edge, 1 px each side
  ctx.strokeStyle = MARK_INK[p]; ctx.lineWidth = w; ctx.stroke();
  ctx.restore();
}

/** spark: the fuse fizzes while the bomb is held (now = time in ms; still = reduced motion, a fixed picture) */
export function bombShape(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, spark?: { now: number; still: boolean }) {
  const g = ctx.createRadialGradient(x - r * 0.35, y - r * 0.4, r * 0.1, x, y, r);
  g.addColorStop(0, '#5a5a5a'); g.addColorStop(0.6, COLORS.bomb); g.addColorStop(1, '#111');
  ctx.fillStyle = g; ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fill();
  ctx.strokeStyle = COLORS.fuse; ctx.lineWidth = Math.max(2, r * 0.16); ctx.lineCap = 'round';
  ctx.beginPath(); ctx.moveTo(x + r * 0.5, y - r * 0.75); ctx.quadraticCurveTo(x + r * 0.9, y - r * 1.3, x + r * 1.2, y - r * 1.05); ctx.stroke();
  if (spark) {
    const tx = x + r * 1.2, ty = y - r * 1.05;
    for (let i = 0; i < 3; i++) {
      const ph = spark.still ? i / 3 : ((spark.now / 600) + i / 3) % 1, a = i * 2.1 + ph * 2, d = r * (0.2 + ph * 0.5);
      ctx.fillStyle = `rgba(255,${200 + i * 20},80,${spark.still ? 0.9 : 1 - ph})`;
      ctx.beginPath(); ctx.arc(tx + Math.cos(a) * d, ty + Math.sin(a) * d, Math.max(1.5, r * 0.12), 0, 7); ctx.fill();
    }
  }
}

// Grey stone (3–4 players): matte, no mark, a dull grey that sits apart from the four colours, the purple ground,
// the gold band and the yellow 「あなた」 tag (docs/requirements/2026-12-23_4人対戦テストの直し.md B2)
export const STONE_TONE = { light: '#A39DAD', base: '#8A8494', deep: '#625C6C' };
export function stone(ctx: CanvasRenderingContext2D, x: number, y: number, s: number, a = 1) {
  const t = STONE_TONE; ctx.save(); ctx.globalAlpha = a;
  const g = ctx.createLinearGradient(x, y, x + s * 0.3, y + s); g.addColorStop(0, t.light); g.addColorStop(0.6, t.base); g.addColorStop(1, t.deep);
  ctx.fillStyle = g; rr(ctx, x, y, s, s, s * 0.22); ctx.fill();
  ctx.save(); rr(ctx, x, y, s, s, s * 0.22); ctx.clip();
  ctx.fillStyle = 'rgba(0,0,0,0.25)'; ctx.fillRect(x, y + s * 0.86, s, s);
  ctx.fillStyle = 'rgba(255,255,255,0.18)'; ctx.fillRect(x, y, s, s * 0.07);
  // a few dents so it reads as stone, not as a fifth gummy (fixed spots: the same on every screen)
  ctx.fillStyle = 'rgba(40,30,55,0.22)';
  for (const [px, py, pr] of [[0.3, 0.38, 0.07], [0.66, 0.3, 0.05], [0.55, 0.64, 0.08], [0.24, 0.7, 0.045]]) { ctx.beginPath(); ctx.arc(x + s * px, y + s * py, s * pr, 0, 7); ctx.fill(); }
  ctx.restore(); ctx.restore();
}
/** A board cell: a gummy, or a stone */
export function cellBlock(ctx: CanvasRenderingContext2D, x: number, y: number, s: number, p: SPlayer | typeof STONE, a = 1) {
  if (p === STONE) stone(ctx, x, y, s, a); else gummy(ctx, x, y, s, p, a);
}
export const toneOf = (p: SPlayer | typeof STONE) => (p === STONE ? STONE_TONE : TONE[p]);

export const easeOut = (t: number) => 1 - (1 - t) * (1 - t);
export const easeIn = (t: number) => t * t;
