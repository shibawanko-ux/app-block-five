// "Pull everything" game engine: physics, finger input, turn flow and canvas drawing.
// Ported from wireframes/sling-play-mock.html (the agreed reference). Keep numbers in sync with
// docs/requirements/2026-10-26_引っぱる操作の本体移行.md.
import Matter from 'matter-js';
import { COLORS } from '../theme';
import {
  ARM_LEN, bombNeed, COLS, STONE, isPlayer, placeStones, validStones, LEVEL_NAME, setCols, NAME, ROWS, WIN_LEN, blastCells, compact, emptyGrid, judge, levelFromImpact, nextOf, topEmpty, zeroBy, colsFor,
  type BlastLevel, type SCell, type SGrid, type SPlayer,
} from './rules';
import { TONE, bombShape, cellBlock, easeIn, easeOut, gummy, rr, toneOf } from './draw';
import { getCpuMove } from '../cpuPlayer';
import { sound, stretchStop, unlock } from './sound';
import type { ShotData } from '../firebase';

const { Engine, Bodies, Body, Composite, Events } = Matter;

// ── Layout (canvas units; the canvas is scaled by CSS) ──────────────
export const CELL = 34;
const TOP = 30;
const GY = TOP, BOARD_H = ROWS * CELL, PAD_Y = GY + BOARD_H, PAD_H = 100;
export const H = PAD_Y + PAD_H;
const BOMB_R_NEAR = CELL * 0.75, BOMB_R_FAR = CELL * 0.34, BLOCK = CELL - 8;
// Width depends on the columns (applyCols): 10 → 340, 11 → 374, 12 → 408. A full pull always reaches the edge column.
export let W = COLS * CELL;
let HOME = { x: W / 2, y: PAD_Y + 42 };
let MAX_PULL = 110;
/** Set the board width for the next engine (one engine at a time). */
export function applyCols(cols: number) {
  setCols(cols);
  W = cols * CELL;
  HOME = { x: W / 2, y: PAD_Y + 42 };
  MAX_PULL = cols * SENS / 2;   // half the board width in pull, at SENS per column
}

// ── Feel (agreed in the mock) ───────────────────────────────────────
const SENS = 22;          // px of pull per column
const WOBBLE = 0.1;       // aim wobble, in cells
const DRIFT = 0.05;       // sideways flow when released off the column centre
const ARM = 14;           // a gummy needs this much pull DOWN before it can be thrown
const CHARGE_SEC = 0.9;   // power bar: empty → full
const FUSE_MS = 500;
const DEMO_KEY = 'slingDemoSeen';
const THROWN_KEY = 'slingThrown';   // this device has thrown a gummy / a bomb once: the launcher's how-to line is not needed any more
export const TURN_SEC = 30;   // online only: one throw per 30 s, then the turn passes

// Online wording (✍️ writer + 🧪 tester gate, 2026-12-06)
export const ONLINE_TEXT = {
  youAre: (name: string) => `あなたは ${name} だよ`,
  timeUpMine: (opp: string) => `じかんぎれ！ つぎは ${opp}の ばん`,
  timeUpTheirs: 'じかんぎれ！ つぎは あなたの ばん',
  touchTheirTurn: (name: string) => `まってね。${name}の ばん`,
  myTurn: 'あなたの ばん',
  left: (name: string) => `${name}が ぬけた\nこのまま\u00a0つづくよ`,
  next: (name: string) => `つぎは ${name}`,
};

/** Online play: the engine of each screen throws for `me` only and reports results; the other side's throws arrive as events. */
export interface OnlineLink {
  me: SPlayer;
  players: SPlayer[];   // who plays, in seat order (2–4)
  stones?: string;      // 3–4 players: stone heights per column, chosen by the host ('' / missing = none)
  onShot: (turn: number, player: SPlayer, shot: ShotData) => void;
  onSkip: (turn: number, player: SPlayer) => void;
  onGrab: (turn: number, player: SPlayer, on: boolean) => void;
  onDesync: () => void;
}
/** out = the move of a player who left (3–4 players): it is spent in their place, and from then on their turns pass
 *  at once and they no longer count; their gummies stay as walls. It is written into their own turn, so it lands
 *  at the same move on every screen. */
export interface RemoteEv { type: 'shot' | 'skip' | 'grab' | 'out'; player: SPlayer; turn: number; shot?: ShotData; on?: boolean }
const remoteRank = (e: RemoteEv) => e.turn * 2 + (e.type === 'grab' ? 0 : 1);
export const encodeGrid = (g: SGrid) => g.map(row => row.map(p => (p === STONE ? 'x' : p ? p[1] : '.')).join('')).join('');
const LABEL_INK: Record<SPlayer, string> = { p1: '#0E3A4F', p2: '#4A1608', p3: '#0E3F1E', p4: '#4F0E2E' };

export type Holding = 'gummy' | 'bomb';
type State = 'idle' | 'drawing' | 'flying' | 'falling' | 'rolling' | 'stuck' | 'exploding';
type Pt = { x: number; y: number };
type CellBody = Matter.Body & { cell?: { c: number; r: number } };

interface GummyShot { kind: 'gummy'; aimX: number; col: number; t0: number; player: SPlayer; sx: number; sy: number }
interface BombShot { kind: 'bomb'; target: { c: number; r: number }; power: number; core: boolean; t0: number; player: SPlayer; sx: number; sy: number }
type Shot = GummyShot | BombShot;
interface Fuse { c: number; r: number; at: number; level: BlastLevel }
interface Explosion { c: number; r: number; level: BlastLevel; frame: number; hitCount: number; cells: { rr: number; cc: number; p: SCell }[] }
interface Shard { x: number; y: number; vx: number; vy: number; rot: number; vr: number; s: number; p: SPlayer | typeof STONE; t0: number; life: number }

export interface SlingUi {
  current: SPlayer; winner: SPlayer | null; winners: SPlayer[]; isDraw: boolean; endNote: string; holding: Holding;
  bombs: Record<SPlayer, number>; charge: Record<SPlayer, number>; need: Record<SPlayer, number>; wins: Record<SPlayer, number>;   // need = gummies for the next bomb (5→7→9)
  gameOver: boolean; busy: boolean; cpuTurn: boolean;
  remoteTurn: boolean; remoteGrab: boolean;   // online: the other player's turn / they are holding the gummy now
  players: SPlayer[]; out: SPlayer[]; next: SPlayer;   // seat order, who left, who throws after the current player
  full: boolean;   // the jar filled up and the longest run won
  notice: { text: string; id: number } | null;   // online 3–4: someone left (shown in the bottom bar for a few seconds)
  myTurnId: number;   // online 3–4: counts up each time the turn comes back to this screen (band flash)
}

// The CPU (always p2) shows the same pull as a person: grab, pull, hold, let go
interface CpuPlan { start: number; pullEnd: number; releaseAt: number; dx: number; dy: number }

export const RM = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

// The win (DESIGN.md §10): hold 0.2 s after the last gummy lands, then the line puffs one by one (90 ms apart) and
// blows mini gummies up; mini gummies rain over the screen and bounce on the result card's top edge. None with reduced motion.
export const WIN_HOLD = 200, WIN_POP_GAP = 90, WIN_POP_MS = 150, WIN_RAIN_AT = 600;
const CONFETTI_MAX = 80;
interface Confetto { p: SPlayer; x: number; y: number; vx: number; vy: number; rot: number; vr: number; s: number; sway: number; rain: boolean; slow: boolean; t0: number; bounces: number; fade: number; squash: number }

export class SlingEngine {
  private cv: HTMLCanvasElement; private fx: HTMLCanvasElement;
  private mainCtx: CanvasRenderingContext2D; private fxCtx: CanvasRenderingContext2D; private ctx: CanvasRenderingContext2D;
  private onUi: (ui: SlingUi) => void;
  private dpr = Math.min(window.devicePixelRatio || 1, 3);   // device pixels (overlay)
  private rdpr = this.dpr;   // board canvas pixels: grows when the board is shown larger than 340px, so it stays sharp
  private fs = 1;   // text scale: small boards get bigger canvas text so it stays readable (DESIGN.md §8)
  private f = (px: number) => `${Math.round(px * this.fs)}px ${HEAD}`;
  private engine = Engine.create();
  private statics: Matter.Body[] = [];
  private raf = 0; private lastT = 0; private acc = 0;
  private cleanups: (() => void)[] = [];

  // game
  grid: SGrid = emptyGrid();
  current: SPlayer = 'p1'; winner: SPlayer | null = null; winners: SPlayer[] = []; isDraw = false; endNote = ''; gameOver = false;
  holding: Holding = 'gummy';
  bombs: Record<SPlayer, number> = zeroBy(0);
  charge: Record<SPlayer, number> = zeroBy(0);
  bombUses: Record<SPlayer, number> = zeroBy(0);   // bombs thrown this game: the next one takes longer (5→7→9)
  private stones = '';   // 3–4 players: stone heights per column ('' = none)
  wins: Record<SPlayer, number> = zeroBy(0);
  readonly players: SPlayer[];   // seat order; two on one device / against the CPU
  private out = new Set<SPlayer>();   // online 3–4: players whose out move has been applied (skipped, gummies kept, no longer counted)
  private active() { return this.players.filter(p => !this.out.has(p)); }
  /** who throws after p (players who left are passed over) */
  private nextActive(p: SPlayer) { let q = nextOf(this.players, p); for (let i = 0; i < 4 && this.out.has(q); i++) q = nextOf(this.players, q); return q; }
  private nextStarter: SPlayer = 'p1';
  private winCells: [number, number][] | null = null;

  // throw
  state: State = 'idle';
  private pointer: Pt = { x: 0, y: 0 }; private grab: Pt = { x: 0, y: 0 }; private pointerId: number | null = null;
  private drawStart = 0; private coreLo = 0.5; private coreW = 0.07;
  private shot: Shot | null = null; private body: Matter.Body | null = null;
  private still = 0; private fallStart = 0; private firstTouch = false;
  private rollStart = 0; private maxImpact = 0; private impactCap = Infinity; private shownLvl = 0;
  private stickTo: { c: number; r: number; impact: number } | null = null;
  private fuse: Fuse | null = null; private explosion: Explosion | null = null;

  // effects
  private flash: { text: string; at: number } | null = null; private flashDur = 900;
  private slip: { from: number; fromRow: number; to: number; row: number; at: number } | null = null;
  private ripple: { x: number; y: number; at: number } | null = null;
  private settleAnim: { at: number; from: Record<string, number> } | null = null;
  private shards: Shard[] = [];
  private winAt = 0;                       // when the game was decided (the win animation runs from here)
  private popsDone = 0;                    // how many cells of the line have puffed (each blows mini gummies up once)
  private confetti: Confetto[] = []; private fxLast = 0;
  private bombGotFor: SPlayer | null = null; private bombGotAt = 0;
  private padHintAt = -Infinity;
  private cpuNudgeAt = -Infinity;
  private wasInCore = false;   // the person tried to pull during the CPU's turn
  private seen: Record<Holding, boolean> = { gummy: false, bomb: false };
  private thrown: Record<Holding, boolean> = { gummy: false, bomb: false };
  private introAt = -Infinity;   // when this game's "5つ ならべたら かち！" show started (2026-12-23 requirement A6)

  private cpu: boolean;
  private online: OnlineLink | null;
  private frozen = false;          // online game ended (left / disconnected): nothing moves on, nothing is sent
  turnNo = 0;                      // online: move number, same on both screens
  private remoteQ: RemoteEv[] = [];
  private replay: ShotData | null = null;   // the other player's throw being shown
  private replayAt = 0;            // when it started (a replay that never finishes ends the game)
  private lastStepAt = 0;
  private remoteGrab = false; private remoteGrabAt = -Infinity;
  private fallAnim: { x0: number; y0: number; x1: number; y1: number; t0: number; T: number } | null = null;
  private slideAnim: { x0: number; y0: number; x1: number; y1: number; t0: number } | null = null;
  private turnStart = 0;           // online: when the current turn's 30 s started
  private full = false;
  private notice: { text: string; id: number } | null = null;
  private myTurnId = 0; private myTurnAt = 0; private syncedCurrent: SPlayer | null = null;
  private result: Omit<ShotData, 'grid'> | null = null;
  private cpuPlan: CpuPlan | null = null;
  private cpuWaitFrom = 0;
  readonly names: Record<SPlayer, string>;

  constructor(cv: HTMLCanvasElement, fx: HTMLCanvasElement, onUi: (ui: SlingUi) => void, opts: { cpu?: boolean; online?: OnlineLink } = {}) {
    applyCols(opts.online ? colsFor(opts.online.players.length) : 10);
    this.cv = cv; this.fx = fx; this.onUi = onUi;
    this.cpu = !!opts.cpu;
    this.online = opts.online ?? null;
    this.players = this.online?.players.length ? [...this.online.players] : ['p1', 'p2'];
    this.nextStarter = this.players[0];
    if (this.players.length > 2 && validStones(this.online?.stones, COLS)) this.stones = this.online!.stones!;
    this.names = { p1: NAME.p1, p2: this.cpu ? 'CPU' : NAME.p2, p3: NAME.p3, p4: NAME.p4 };
    this.mainCtx = cv.getContext('2d')!; this.fxCtx = fx.getContext('2d')!; this.ctx = this.mainCtx;
    cv.width = W * this.rdpr; cv.height = H * this.rdpr;
    try { Object.assign(this.seen, JSON.parse(localStorage.getItem(DEMO_KEY) || '{}')); } catch { /* storage blocked */ }
    try { Object.assign(this.thrown, JSON.parse(localStorage.getItem(THROWN_KEY) || '{}')); } catch { /* storage blocked */ }
    Events.on(this.engine, 'collisionStart', this.onCollision);
    this.attachInput();
    this.newGame();
    this.raf = requestAnimationFrame(this.loop);
  }

  destroy() {
    stretchStop();
    cancelAnimationFrame(this.raf);
    this.cleanups.forEach(f => f());
    Events.off(this.engine, 'collisionStart', this.onCollision);
    Composite.clear(this.engine.world, false);
    Engine.clear(this.engine);
  }

  // ── Public actions ─────────────────────────────────────────────────
  newGame() {
    this.grid = emptyGrid();
    if (this.stones) placeStones(this.grid, this.stones);
    this.current = this.nextStarter; this.winner = null; this.winners = []; this.isDraw = false; this.endNote = ''; this.gameOver = false; this.full = false; this.syncedCurrent = null;
    this.bombs = zeroBy(0); this.charge = zeroBy(0); this.bombUses = zeroBy(0); this.holding = 'gummy'; this.winCells = null;
    this.flash = null; this.slip = null; this.bombGotFor = null; this.ripple = null; this.settleAnim = null; this.shards = []; this.confetti = []; this.winAt = 0; this.popsDone = 0;
    this.turnNo = 0; this.remoteQ = []; this.replay = null; this.remoteGrab = false; this.fallAnim = null; this.slideAnim = null; this.result = null;
    this.turnStart = performance.now(); this.introAt = this.turnStart;
    this.rollCore(); this.clearFlying(); this.rebuildStatics();
    if (this.online) this.flashText(ONLINE_TEXT.youAre(this.names[this.online.me]));
    this.sync();
  }
  // Called by the React layer with the board's on-screen width (CSS px)
  setDisplayWidth(cssW: number) {
    this.fs = Math.max(1, Math.min(1.35, W / cssW));
    const rdpr = Math.min(this.dpr * Math.max(1, cssW / W), 4);
    if (Math.abs(rdpr - this.rdpr) > 0.01) { this.rdpr = rdpr; this.cv.width = Math.round(W * rdpr); this.cv.height = Math.round(H * rdpr); }
  }
  isCpuTurn() { return this.cpu && this.current === 'p2' && !this.gameOver; }
  /** Not this screen's throw: the CPU's, the online opponent's, or the online game has ended */
  isOtherTurn() { return this.isCpuTurn() || (!!this.online && !this.gameOver && (this.frozen || this.current !== this.online.me)); }
  private isRemoteTurn() { return !!this.online && !this.gameOver && !this.frozen && this.current !== this.online.me; }
  /** Online game ended from outside (left / disconnected / board mismatch): stop throwing, sending and receiving */
  freeze() {
    this.frozen = true; this.remoteQ = []; this.remoteGrab = false;
    stretchStop();
    // stop the throw in flight too, so nothing lands (and no winner appears) after the end message
    this.clearFlying(); this.fallAnim = null; this.slideAnim = null; this.replay = null; this.result = null;
    this.confetti = []; this.winAt = 0;
    this.sync();
  }
  /** Online: an event from the other player (kept in move order, applied when the board is still) */
  enqueueRemote(ev: RemoteEv) {
    if (!this.online || this.frozen || this.gameOver) return;
    if (!Number.isInteger(ev.turn) || ev.turn < 0 || !this.players.includes(ev.player)) return;   // not a move of this game
    if (!['shot', 'skip', 'grab', 'out'].includes(ev.type) || (ev.type === 'out' && this.players.length < 3)) return;
    const q = this.remoteQ, r = remoteRank(ev);
    let i = q.length;
    while (i > 0 && remoteRank(q[i - 1]) > r) i--;
    q.splice(i, 0, ev);
  }
  resetWins() { this.wins = zeroBy(0); this.newGame(); }
  toggleBomb() {
    if (this.state !== 'idle' || this.gameOver || this.isOtherTurn()) return;
    if (this.holding === 'bomb') this.holding = 'gummy';
    else if (this.bombs[this.current] > 0) this.holding = 'bomb';
    this.sync();
  }

  private sync() {
    // online 3–4: the turn came back to this screen → the held gummy hops once and the band flashes
    const o = this.online;
    if (o && this.players.length > 2 && !this.gameOver && this.current === o.me && this.syncedCurrent !== null && this.syncedCurrent !== o.me) {
      this.myTurnId++; this.myTurnAt = performance.now();
    }
    this.syncedCurrent = this.current;
    if (this.holding === 'bomb' && this.bombs[this.current] === 0 && this.state === 'idle') this.holding = 'gummy';
    this.onUi({
      current: this.current, winner: this.winner, winners: [...this.winners], isDraw: this.isDraw, endNote: this.endNote, holding: this.holding,
      bombs: { ...this.bombs }, charge: { ...this.charge }, need: { p1: bombNeed(this.bombUses.p1), p2: bombNeed(this.bombUses.p2), p3: bombNeed(this.bombUses.p3), p4: bombNeed(this.bombUses.p4) }, wins: { ...this.wins }, gameOver: this.gameOver, busy: this.state !== 'idle', cpuTurn: this.isCpuTurn(),
      remoteTurn: this.isRemoteTurn(), remoteGrab: this.isRemoteTurn() && this.remoteGrab,
      players: [...this.players], out: [...this.out], next: this.nextActive(this.current),
      full: this.full, notice: this.notice, myTurnId: this.myTurnId,
    });
  }

  // ── Physics helpers ────────────────────────────────────────────────
  private rebuildStatics() {
    this.statics.forEach(b => Composite.remove(this.engine.world, b));
    this.statics = [
      Bodies.rectangle(W / 2, PAD_Y + 25, W + 100, 50, { isStatic: true }),
      Bodies.rectangle(-25, GY + BOARD_H / 2, 50, BOARD_H * 3, { isStatic: true }),
      Bodies.rectangle(W + 25, GY + BOARD_H / 2, 50, BOARD_H * 3, { isStatic: true }),
    ];
    for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) if (this.grid[r][c]) {
      const g: CellBody = Bodies.rectangle(c * CELL + CELL / 2, GY + r * CELL + CELL / 2, BLOCK, BLOCK, { isStatic: true, chamfer: { radius: 8 }, friction: 0.1 });
      g.cell = { c, r }; this.statics.push(g);
    }
    Composite.add(this.engine.world, this.statics);
  }
  private clearFlying() {
    if (this.body) Composite.remove(this.engine.world, this.body);
    this.body = null; this.shot = null; this.fuse = null; this.explosion = null; this.stickTo = null; this.cpuPlan = null; this.state = 'idle';
  }
  private colOf = (x: number) => Math.max(0, Math.min(COLS - 1, Math.floor(x / CELL)));
  private topEmpty = (c: number) => topEmpty(this.grid, c);

  // ── Aiming ─────────────────────────────────────────────────────────
  private chargePower(now: number) { const p = ((now - this.drawStart) / 1000 / CHARGE_SEC) % 2; return p <= 1 ? p : 2 - p; }
  // The gold band is drawn once per turn (not per pull), so pulling again can't fish for a wide band
  private rollCore() { this.coreW = 0.04 + Math.random() * 0.06; this.coreLo = 0.3 + Math.random() * (0.9 - this.coreW - 0.3); }
  private isCore = (pw: number) => pw >= this.coreLo && pw <= this.coreLo + this.coreW;
  // Pull is measured from where the finger went down; x and y clamped separately
  private pullVec() {
    const dx = Math.max(-MAX_PULL, Math.min(MAX_PULL, this.pointer.x - this.grab.x));
    const dy = Math.max(0, Math.min(MAX_PULL, this.pointer.y - this.grab.y));
    return { dx, dy, len: Math.hypot(dx, dy) };
  }
  // Gummy: a small pull down arms it. Bomb: a short hold arms it; moving back above the press point cancels.
  private isArmed() {
    if (this.holding === 'gummy') return this.pullVec().dy >= ARM;
    return performance.now() - this.drawStart >= 300 && this.pointer.y >= this.grab.y - 16;
  }
  // Pull sideways → the opposite column. Bomb: half of the max pull reaches the top row.
  private aimPoint(now: number) {
    const { dx, dy } = this.pullVec(), t = now / 1000;
    if (this.holding === 'gummy') {
      const amp = WOBBLE * CELL;
      const x = W / 2 - dx * (CELL / SENS) + amp * (Math.sin(t * 2.3) * 0.6 + Math.sin(t * 5.1 + 1) * 0.4);
      return { x: Math.max(4, Math.min(W - 4, x)), y: GY + BOARD_H / 2 };
    }
    const amp = Math.min(6, 2 + Math.max(0, (now - this.drawStart) / 1000 - 1.5) * 2);
    return {
      x: Math.max(2, Math.min(W - 2, W / 2 - dx * (W / 2) / MAX_PULL + amp * (Math.sin(t * 2.1) * 0.6 + Math.sin(t * 5.3 + 1) * 0.4))),
      y: GY + BOARD_H - 4 - Math.min(1, dy / (MAX_PULL * 0.5)) * (BOARD_H + 18) + amp * (Math.sin(t * 1.7 + 2) * 0.6 + Math.sin(t * 4.1) * 0.4),
    };
  }

  // ── Input ──────────────────────────────────────────────────────────
  private local(e: PointerEvent): Pt {
    const r = this.cv.getBoundingClientRect();
    return { x: (e.clientX - r.left) * (W / r.width), y: (e.clientY - r.top) * (H / r.height) };
  }
  private attachInput() {
    const cv = this.cv, mine = (e: PointerEvent) => e.pointerId === this.pointerId;
    const cancel = () => { stretchStop(); if (this.state === 'drawing' && !this.cpuPlan) { this.state = 'idle'; this.sendGrab(false); this.sync(); } };
    const on = <K extends keyof HTMLElementEventMap>(t: EventTarget, type: K | string, fn: (e: never) => void) => {
      t.addEventListener(type, fn as EventListener); this.cleanups.push(() => t.removeEventListener(type, fn as EventListener));
    };
    on(cv, 'pointerdown', (e: PointerEvent) => {
      if (this.gameOver || this.frozen || e.button !== 0) return;   // the result card starts the next game / online game ended
      const p = this.local(e);
      unlock();   // browsers only allow sound after a touch
      if (this.isOtherTurn()) { if (p.y >= PAD_Y - 10) { this.cpuNudgeAt = performance.now(); sound.buzz(); } return; }
      if (this.state !== 'idle') return;
      if (p.y < PAD_Y - 10) { this.padHintAt = performance.now(); return; }   // tapped the jar: point at the launcher
      e.preventDefault();
      try { cv.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
      this.state = 'drawing'; this.pointer = p; this.grab = p; this.pointerId = e.pointerId; this.drawStart = performance.now();
      if (!this.seen[this.holding]) this.markSeen(this.holding);
      this.slip = null; this.flash = null;
      this.sendGrab(true);
      this.sync();
    });
    on(cv, 'pointermove', (e: PointerEvent) => { if (this.state === 'drawing' && mine(e)) this.pointer = this.local(e); });
    // touch counts as a user gesture on pointerup (not always on pointerdown), so unlock here too
    on(cv, 'pointerup', (e: PointerEvent) => { unlock(); if (this.state === 'drawing' && mine(e)) this.release(); });
    on(cv, 'pointercancel', (e: PointerEvent) => { if (mine(e)) cancel(); });
    on(cv, 'lostpointercapture', (e: PointerEvent) => { if (mine(e)) cancel(); });
    // a touch long-press (holding a bomb for the gold band) can fire contextmenu: swallow it, only a mouse right-click cancels
    on(cv, 'contextmenu', (e: PointerEvent) => { e.preventDefault(); if (e.pointerType !== 'touch') cancel(); });
    on(window, 'blur', cancel);
    on(document, 'visibilitychange', () => { if (document.hidden) cancel(); });
  }
  private markSeen(kind: Holding) {
    this.seen[kind] = true;
    try { localStorage.setItem(DEMO_KEY, JSON.stringify(this.seen)); } catch { /* storage blocked */ }
  }

  private release() {
    const now = performance.now(), a = this.aimPoint(now);
    this.cpuPlan = null;
    if (!this.isArmed()) { this.state = 'idle'; this.flashText('やめました'); this.sendGrab(false); this.sync(); return; }
    const { dx, dy } = this.pullVec(), sx = HOME.x + dx * 0.55, sy = HOME.y + dy * 0.55;
    if (this.holding === 'gummy') {
      const col = this.colOf(a.x);
      if (this.topEmpty(col) < 0) { this.state = 'idle'; this.flashText('そこは いっぱい'); this.sendGrab(false); this.sync(); return; }
      this.shot = { kind: 'gummy', aimX: a.x, col, t0: now, player: this.current, sx, sy };
    } else {
      const pw = this.chargePower(now);
      this.shot = {
        kind: 'bomb', target: { c: this.colOf(a.x), r: Math.max(-1, Math.min(ROWS - 1, Math.floor((a.y - GY) / CELL))) },
        power: pw, core: this.isCore(pw), t0: now, player: this.current, sx, sy,
      };
      this.useBomb();   // used up the moment it is thrown, hit or miss
    }
    if (!this.isOtherTurn() && !this.thrown[this.holding]) {   // a person's own throw (the CPU also comes through here)
      this.thrown[this.holding] = true;
      try { localStorage.setItem(THROWN_KEY, JSON.stringify(this.thrown)); } catch { /* storage blocked */ }
    }
    sound.pop(Math.min(1, this.pullVec().len / MAX_PULL));
    this.state = 'flying';
    this.sync();
  }

  // ── Arrivals ───────────────────────────────────────────────────────
  private gummyArrive(s: GummyShot) {
    const entryY = GY - CELL * 0.5;
    const body = Bodies.rectangle(s.aimX, entryY, BLOCK, BLOCK, { chamfer: { radius: 8 }, restitution: 0.15, friction: 0.4, frictionAir: 0.01 });
    // Sideways speed grows with how far from the column centre it was released (scaled to the fall height)
    const fall = Math.max(CELL, GY + this.topEmpty(s.col) * CELL - entryY);
    const drift = (s.aimX - (s.col * CELL + CELL / 2)) * DRIFT * 0.25 * Math.min(2.0, Math.sqrt(BOARD_H / fall)) / Math.sqrt(BOARD_H / (BOARD_H - CELL));
    Body.setInertia(body, Infinity);
    Body.setVelocity(body, { x: drift, y: 4 });
    Composite.add(this.engine.world, body);
    this.body = body; this.still = 0; this.firstTouch = false; this.fallStart = performance.now(); this.state = 'falling';
  }
  private gummySettle(s: GummyShot) {
    const x = this.body!.position.x;
    Composite.remove(this.engine.world, this.body!); this.body = null;
    let col = this.colOf(x);
    if (this.topEmpty(col) < 0) {
      for (let d = 1; d < COLS; d++) {
        if (col - d >= 0 && this.topEmpty(col - d) >= 0) { col -= d; break; }
        if (col + d < COLS && this.topEmpty(col + d) >= 0) { col += d; break; }
      }
    }
    this.placeGummy(s, col);
  }
  // Puts the gummy in its final column (decided by the physics here, or sent by the other player) and ends the turn
  private placeGummy(s: GummyShot, col: number) {
    const aimRow = this.topEmpty(s.col);   // where it would have landed in the aimed column
    const row = this.topEmpty(col);
    this.result = { kind: 'gummy', ax: Math.round(s.aimX * 100) / 100, tc: s.col, c: col, r: row };
    this.grid[row][col] = s.player;
    if (col !== s.col) {
      this.slip = { from: s.col, fromRow: aimRow, to: col, row, at: performance.now() };
      const n = Math.abs(col - s.col);
      this.flashText(n === 1 ? 'おっと！ となりへ' : `おっと！ ${n}れつ ずれた`);
      sound.squish(n);
    } else sound.boing();
    this.rebuildStatics();
    if (this.bombs[s.player] === 0) {   // holding a bomb stops the count (one bomb at a time)
      const need = bombNeed(this.bombUses[s.player]);
      this.charge[s.player] = Math.min(need, this.charge[s.player] + 1);
      if (this.charge[s.player] === need) {
        this.bombs[s.player] = 1; this.bombGotFor = s.player; this.bombGotAt = performance.now() + (this.flash ? 900 : 0);
        sound.coin(Math.max(0, this.bombGotAt - performance.now()) / 1000);   // scheduled by Web Audio, with the 「ばくだん ゲット！」 text
      }
    }
    this.endTurn();
  }
  /** The bomb leaves the hand: the count starts again from 0 toward the next, longer step */
  private useBomb() { const p = this.current; this.bombs[p] = 0; this.charge[p] = 0; this.bombUses[p]++; }
  private blastLevel(s: BombShot, lv: BlastLevel): BlastLevel { return s.core ? 4 : lv; }
  private bombArrive(s: BombShot) {
    const { target } = s, cx = target.c * CELL + CELL / 2, speed = 3 + s.power * 10;
    if (target.r < 0) { this.startRoll(cx, GY - CELL * 0.4, speed); return; }
    if (this.grid[target.r][target.c]) {
      const impact = speed * (0.75 + Math.random() * 0.3);
      this.hitText(impact);
      this.fuse = { c: target.c, r: target.r, at: performance.now(), level: this.blastLevel(s, levelFromImpact(impact)) };
      this.state = 'stuck'; return;
    }
    this.startRoll(cx, GY + target.r * CELL + CELL / 2, speed);
  }
  private startRoll(x: number, y: number, speed: number) {
    const body = Bodies.circle(x, y, BOMB_R_FAR, { restitution: 0.35, friction: 0.1, frictionAir: 0.01, density: 0.004 });
    Body.setVelocity(body, { x: (Math.random() - 0.5) * speed * 0.24, y: speed * 0.45 });
    Composite.add(this.engine.world, body);
    this.body = body; this.maxImpact = speed * 0.3; this.impactCap = speed * (0.75 + Math.random() * 0.3);
    this.shownLvl = 0; this.still = 0; this.stickTo = null; this.rollStart = performance.now(); this.state = 'rolling';
  }
  private onCollision = (ev: Matter.IEventCollision<Matter.Engine>) => {
    const body = this.body; if (!body) return;
    const mineP = ev.pairs.filter(pr => pr.bodyA === body || pr.bodyB === body);
    if (!mineP.length) return;
    if (this.state === 'falling' && !this.firstTouch) {
      // landing soaks up most of the sideways drift, so only edge releases / corners make it slip
      this.firstTouch = true;
      Body.setVelocity(body, { x: body.velocity.x * 0.2, y: body.velocity.y });
    }
    if (this.state !== 'rolling') return;
    for (const pr of mineP) {
      const v = body.velocity, impact = Math.hypot(v.x, v.y);
      const hit = (pr.bodyA === body ? pr.bodyB : pr.bodyA) as CellBody;
      // a bomb aimed at an empty cell sticks to the first gummy it touches (floor/walls only make it roll)
      if (hit.cell && !this.stickTo) this.stickTo = { ...hit.cell, impact: Math.min(Math.max(impact, this.maxImpact), this.impactCap) };
      const lv = levelFromImpact(Math.min(impact, this.impactCap));
      if (impact > 1.5 && lv > this.shownLvl) { this.shownLvl = lv; this.hitText(Math.min(impact, this.impactCap)); }
      this.maxImpact = Math.max(this.maxImpact, impact);
    }
  };
  private hitText(impact: number) {
    this.flashText(LEVEL_NAME[levelFromImpact(impact)]);
  }
  private bombSettle(s: BombShot, now: number) {
    const { x, y } = this.body!.position;
    Composite.remove(this.engine.world, this.body!); this.body = null;
    // falling can't make it stronger than the throw
    this.fuse = { c: this.colOf(x), r: Math.max(0, Math.min(ROWS - 1, Math.floor((y - GY) / CELL))), at: now, level: this.blastLevel(s, levelFromImpact(Math.min(this.maxImpact, this.impactCap))) };
    this.state = 'stuck';
  }
  private bombStick(s: BombShot, now: number) {
    Composite.remove(this.engine.world, this.body!); this.body = null;
    const { c, r, impact } = this.stickTo!; this.stickTo = null;
    this.ripple = { x: c * CELL + CELL / 2, y: GY + r * CELL + CELL / 2, at: now };
    this.fuse = { c, r, at: now, level: this.blastLevel(s, levelFromImpact(impact)) };
    this.state = 'stuck';
  }
  private explode(s: BombShot) {
    const { c, r, level } = this.fuse!;
    this.result = { kind: 'bomb', ax: s.target.c * CELL + CELL / 2, tc: s.target.c, tr: s.target.r, c, r, core: s.core, lv: level };
    const cells = blastCells(level, c, r).map(([rr, cc]) => ({ rr, cc, p: this.grid[rr][cc] }));
    const hitCount = cells.filter(x => x.p).length;
    this.explosion = { c, r, level, frame: 0, hitCount, cells };
    sound.boom(hitCount ? level : 1);
    if (!RM) cells.forEach(({ rr, cc, p }) => { if (p) this.burst(cc * CELL + CELL / 2, GY + rr * CELL + CELL / 2, p, (Math.abs(rr - r) + Math.abs(cc - c)) * 42, level); });
    cells.forEach(({ rr, cc }) => { this.grid[rr][cc] = null; });
    this.flashText(hitCount ? (s.core ? 'コア！' : '') + LEVEL_NAME[level] : 'はずれ！');
    this.fuse = null; this.state = 'exploding';
  }
  private afterExplosion() {
    const from = compact(this.grid);
    this.settleAnim = RM || !Object.keys(from).length ? null : { at: performance.now(), from };
    this.rebuildStatics();
    this.holding = 'gummy';
    this.endTurn();
  }
  private burst(x: number, y: number, p: SPlayer | typeof STONE, delay: number, level: BlastLevel) {
    const t0 = performance.now() + delay, n = level === 4 ? 9 : 7;
    for (let i = 0; i < n; i++) {
      const a = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 1.6, sp = 2.2 + Math.random() * (level === 4 ? 4.5 : 3);
      this.shards.push({ x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 1, rot: Math.random() * 6, vr: (Math.random() - 0.5) * 0.5, s: 5 + Math.random() * 6, p, t0, life: 650 + Math.random() * 300 });
    }
  }

  // ── The win ────────────────────────────────────────────────────────
  /** How much cell i of the winning line is puffed right now (0..1) */
  private popK(i: number, now: number) {
    if (RM || !this.winAt) return 0;
    const t = now - (this.winAt + WIN_HOLD + i * WIN_POP_GAP);
    return t > 0 && t < WIN_POP_MS ? Math.sin(Math.PI * t / WIN_POP_MS) : 0;
  }
  /** The rain: the winners' colours (a draw: the first two players', a few and slow; the CPU's win: fewer) */
  private queueRain(at: number) {
    const draw = !this.winner, pool = draw ? this.active().slice(0, 2) : this.winners;
    // leave room for the puffs (6 per cell of the line, which can be longer than 5 when two lines meet)
    const room = CONFETTI_MAX - (this.winCells?.length ?? 5) * 6;
    const n = Math.max(0, Math.min(room, draw ? 12 : this.cpu && this.winner === 'p2' ? 22 : 50));
    for (let k = 0; k < n; k++) this.addConfetto(pool[k % pool.length], NaN, -20 - Math.random() * 40, (Math.random() - 0.5) * 1.2, 1 + Math.random() * 1.5, true, draw, at + k * (draw ? 70 : 28));
  }
  /** x = NaN: anywhere across the screen (picked when it starts) */
  private addConfetto(p: SPlayer, x: number, y: number, vx: number, vy: number, rain: boolean, slow: boolean, t0: number) {
    if (this.confetti.length >= CONFETTI_MAX) return;
    this.confetti.push({ p, x, y, vx, vy, rot: Math.random() * 6, vr: (Math.random() - 0.5) * 0.12, s: 10 + Math.random() * 4, sway: Math.random() * 6, rain, slow, t0, bounces: 0, fade: 0, squash: 0 });
  }
  /** Mini gummies on the overlay, in its CSS px. They land on the line just below the board (the result card's top edge). */
  private drawConfetti(now: number, box: DOMRect, r: DOMRect, k: number) {
    const ctx = this.fxCtx, dpr = this.dpr;
    // the line puffs one by one: each cell blows six mini gummies up once
    if (!RM && this.winAt && this.winCells) {
      while (this.popsDone < this.winCells.length && now >= this.winAt + WIN_HOLD + this.popsDone * WIN_POP_GAP) {
        const [rw, c] = this.winCells[this.popsDone++], p = this.grid[rw]?.[c];
        if (!isPlayer(p)) continue;
        const cx = r.left - box.left + (c * CELL + CELL / 2) * k, cy = r.top - box.top + (GY + rw * CELL + CELL / 2) * k;
        for (let j = 0; j < 6; j++) this.addConfetto(p, cx, cy, (Math.random() - 0.5) * 3, -4.5 - Math.random() * 3, false, false, now);
      }
    }
    if (!this.confetti.length) { this.fxLast = now; return; }
    const f = Math.min(3, (now - (this.fxLast || now)) / 16.67); this.fxLast = now;
    const floor = r.bottom - box.top + 10, left = r.left - box.left, right = r.right - box.left;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    for (let i = this.confetti.length - 1; i >= 0; i--) {
      const q = this.confetti[i];
      if (now < q.t0) continue;
      if (Number.isNaN(q.x)) q.x = 10 + Math.random() * Math.max(20, box.width - 20);
      q.vy += (q.slow ? 0.06 : q.rain ? 0.11 : 0.22) * f;
      q.x += (q.vx + (q.rain ? Math.sin((now - q.t0) / 300 + q.sway) * 0.5 : 0)) * f; q.y += q.vy * f; q.rot += q.vr * f;
      if (q.vy > 0 && q.y + q.s / 2 > floor && q.y - q.vy * f + q.s / 2 <= floor && q.x > left && q.x < right) {   // lands on the card's top edge: squash, bounce, then go
        q.y = floor - q.s / 2; q.vy = -q.vy * 0.38; q.vx *= 0.7; q.bounces++; q.squash = now;
        if (q.bounces >= 1 && !q.fade) q.fade = now;
      }
      let a = 1;
      if (q.fade) { a = 1 - (now - q.fade) / 220; if (a <= 0) { this.confetti.splice(i, 1); continue; } }
      if (q.y > box.height + 30) { this.confetti.splice(i, 1); continue; }
      const sq = q.squash ? Math.max(0, 1 - (now - q.squash) / 160) : 0;
      ctx.save(); ctx.translate(q.x, q.y); ctx.rotate(q.rot); ctx.scale(1 + 0.25 * sq, 1 - 0.25 * sq);
      gummy(ctx, -q.s / 2, -q.s / 2, q.s, q.p, a);
      ctx.restore();
    }
  }
  /** "もういっかい" pressed: the rain goes at once */
  clearConfetti() { this.confetti = []; }

  private endTurn() {
    const thrower = this.shot!.player;
    this.shot = null; this.state = 'idle';
    if (this.online && !this.frozen) {
      const grid = encodeGrid(this.grid);
      if (this.replay) {
        // the board worked out here from the sent result must be the one the thrower ended with
        const sent = this.replay.grid; this.replay = null;
        if (sent !== grid) { this.online.onDesync(); this.freeze(); return; }
      } else if (thrower === this.online.me && this.result) {
        this.online.onShot(this.turnNo, thrower, { ...this.result, grid });
      }
      this.turnNo++; this.result = null; this.remoteGrab = false; this.turnStart = performance.now();
    }
    const res = judge(this.grid, thrower, this.active(), this.players.length > 2);
    if (res.winner) { this.winner = res.winner; this.winners = res.winners; this.winCells = res.cells; this.endNote = res.note; this.full = !!res.full; }
    else if (res.draw) this.isDraw = true;
    else { this.current = nextOf(this.players, thrower); this.winCells = null; this.rollCore(); sound.pico(0.25); }
    if (this.winner || this.isDraw) {
      this.gameOver = true; this.holding = 'gummy';
      if (this.winner) { this.winners.forEach(w => this.wins[w]++); sound.win(); }
      this.winAt = performance.now(); this.popsDone = 0;
      if (!RM) this.queueRain(this.winAt + WIN_HOLD + WIN_RAIN_AT);
      // two players: the loser starts next; more: the start moves round the seats
      this.nextStarter = this.players.length === 2 && !this.isDraw ? nextOf(this.players, this.winner!) : nextOf(this.players, this.nextStarter);
    }
    this.sync();
  }

  // ── CPU ────────────────────────────────────────────────────────────
  private cpuStep(now: number) {
    if (this.replay) { this.planStep(now); return; }
    if (!this.isCpuTurn()) { this.cpuWaitFrom = 0; return; }
    if (this.state === 'idle' && !this.cpuPlan) {
      if (!this.cpuWaitFrom) { this.cpuWaitFrom = now; return; }
      if (now - this.cpuWaitFrom < 300) return;   // a short "thinking" pause after the person's throw
      this.cpuWaitFrom = 0;
      this.planCpu(now);
      return;
    }
    this.planStep(now);
  }
  // Moves the pretend finger of a planned pull (the CPU's, or the online opponent's throw being shown)
  private planStep(now: number) {
    const p = this.cpuPlan;
    if (this.state !== 'drawing' || !p) return;
    const k = p.pullEnd > p.start ? easeOut(Math.min(1, (now - p.start) / (p.pullEnd - p.start))) : 1;
    this.pointer = { x: this.grab.x + p.dx * k, y: this.grab.y + p.dy * k };
    if (now >= p.releaseAt) { if (this.replay) this.releaseReplay(now); else this.release(); }
  }

  // ── Online ─────────────────────────────────────────────────────────
  private sendGrab(on: boolean) {
    const o = this.online;
    if (o && !this.frozen && !this.gameOver && this.current === o.me) o.onGrab(this.turnNo, o.me, on);
  }
  private passTurn(note: string | null) {
    if (this.state === 'drawing') { stretchStop(); this.state = 'idle'; }
    this.cpuPlan = null;
    this.turnNo++; this.current = nextOf(this.players, this.current); this.holding = 'gummy'; this.remoteGrab = false;
    this.turnStart = performance.now(); this.rollCore(); if (note) { this.flashText(note); sound.pico(0.25); }
    this.sync();
  }
  /** Online: moves received but not shown yet (the screen may be in the background, so the sender is not stalled) */
  pendingRemote() { return this.remoteQ.filter(e => e.turn <= this.turnNo).length + (this.replay ? 1 : 0); }
  /** Online: this player's out move has been applied here */
  isOut(p: SPlayer) { return this.out.has(p); }
  private onlineStep(now: number) {
    const o = this.online;
    if (!o || this.frozen || this.gameOver) return;
    // a replay lasts about 2 s; one stuck for 10 s means something is broken: end instead of waiting forever
    // (time the tab spent in the background, with no frames, does not count)
    if (this.lastStepAt && now - this.lastStepAt > 200) this.replayAt += now - this.lastStepAt;
    this.lastStepAt = now;
    if (this.replay && now - this.replayAt > 10000) { o.onDesync(); this.freeze(); return; }
    // own time: 30 s from when this turn started here (after the other player's throw finished showing)
    if (this.current === o.me && (this.state === 'idle' || this.state === 'drawing') && now - this.turnStart >= TURN_SEC * 1000) {
      o.onSkip(this.turnNo, o.me);
      this.passTurn(ONLINE_TEXT.timeUpMine(this.names[this.nextActive(o.me)]));
      return;
    }
    // the other player's events, in move order, only while the board is still
    while (this.state === 'idle' && !this.replay && !this.gameOver && !this.frozen) {
      // a player who left: their turn passes at once (every screen spends the same move number on it)
      if (this.out.has(this.current)) { this.passTurn(null); continue; }
      if (!this.remoteQ.length) return;
      const ev = this.remoteQ[0];
      if (ev.turn < this.turnNo) { this.remoteQ.shift(); continue; }   // already applied (own moves come back too)
      if (ev.turn > this.turnNo) return;                               // an earlier move has not arrived yet
      this.remoteQ.shift();
      if (ev.type === 'out') {
        // written into the turn of the player who left, so it is spent at the same move everywhere
        if (ev.player !== this.current || ev.player === o.me || this.players.length < 3) { o.onDesync(); this.freeze(); return; }
        this.out.add(ev.player);
        this.notice = { text: ONLINE_TEXT.left(this.names[ev.player]), id: (this.notice?.id ?? 0) + 1 };
        this.passTurn(null);
        continue;
      }
      if (ev.player !== this.current || ev.player === o.me) { if (ev.type !== 'grab') { o.onDesync(); this.freeze(); } return; }
      if (ev.type === 'grab') { this.remoteGrab = !!ev.on; this.remoteGrabAt = now; this.sync(); continue; }
      if (ev.type === 'skip') {
        const nx = this.nextActive(this.current);   // 3–4 players: the one after them may not be this screen
        this.passTurn(nx === o.me ? ONLINE_TEXT.timeUpTheirs : ONLINE_TEXT.timeUpMine(this.names[nx]));
        continue;
      }
      if (ev.type !== 'shot' || !ev.shot) { o.onDesync(); this.freeze(); return; }
      this.startReplay(ev.shot, now);
      return;
    }
  }
  // The other player's throw: check it against the rules, then show the same pull as the CPU's and fly it
  private startReplay(sh: ShotData, now: number) {
    // every number must be a whole cell index on the board (a fraction would write outside the grid)
    const cell = (v: unknown, lo: number, hi: number) => Number.isInteger(v) && (v as number) >= lo && (v as number) < hi;
    const ok = typeof sh === 'object' && sh !== null && Number.isFinite(sh.ax) && cell(sh.tc, 0, COLS) && cell(sh.c, 0, COLS)
      && typeof sh.grid === 'string' && sh.grid.length === ROWS * COLS && /^[.1234x]+$/.test(sh.grid)
      && (sh.kind === 'gummy'
        ? cell(sh.r, 0, ROWS) && this.topEmpty(sh.c) === sh.r
        : sh.kind === 'bomb' && this.bombs[this.current] > 0 && cell(sh.r, 0, ROWS) && cell(sh.tr, -1, ROWS) && [1, 2, 3, 4].includes(sh.lv as number));
    if (!ok) { this.online!.onDesync(); this.freeze(); return; }
    this.replay = sh; this.replayAt = now; this.remoteGrab = false;
    this.holding = sh.kind;
    let dx: number, dy: number;
    if (sh.kind === 'gummy') { dx = (W / 2 - sh.ax) * SENS / CELL; dy = 30; }
    else {
      const tx = sh.tc * CELL + CELL / 2, ty = GY + (sh.tr ?? 0) * CELL + CELL / 2;
      dx = (W / 2 - tx) * MAX_PULL / (W / 2);
      dy = Math.max(0, Math.min(1, (GY + BOARD_H - 4 - ty) / (BOARD_H + 18))) * MAX_PULL * 0.5;
    }
    dx = Math.max(-MAX_PULL, Math.min(MAX_PULL, dx));
    const pullMs = RM ? 0 : 350, holdMs = RM ? 0 : 150;
    this.grab = { ...HOME }; this.pointer = { ...HOME }; this.pointerId = null;
    this.drawStart = now; this.state = 'drawing'; this.slip = null; this.flash = null;
    this.cpuPlan = { start: now, pullEnd: now + pullMs, releaseAt: now + pullMs + holdMs, dx, dy };
    this.sync();
  }
  private releaseReplay(now: number) {
    const sh = this.replay!; this.cpuPlan = null;
    const { dx, dy } = this.pullVec(), sx = HOME.x + dx * 0.55, sy = HOME.y + dy * 0.55;
    if (sh.kind === 'gummy') this.shot = { kind: 'gummy', aimX: sh.ax, col: sh.tc, t0: now, player: this.current, sx, sy };
    else {
      this.shot = { kind: 'bomb', target: { c: sh.tc, r: sh.tr ?? 0 }, power: 0.5, core: !!sh.core, t0: now, player: this.current, sx, sy };
      this.useBomb();
    }
    sound.pop(Math.min(1, this.pullVec().len / MAX_PULL));
    this.state = 'flying';
    this.sync();
  }
  // After the flight: no physics here, the gummy falls straight to where it landed on the thrower's screen
  private replayGummyArrive(s: GummyShot, now: number) {
    const sh = this.replay!, x1 = sh.c * CELL + CELL / 2, y0 = GY - CELL * 0.5, y1 = GY + sh.r * CELL + CELL / 2;
    this.fallAnim = { x0: s.aimX, y0, x1, y1, t0: now, T: RM ? 0 : 160 + (y1 - y0) * 0.9 };
    this.state = 'falling';
  }
  private replayBombArrive(s: BombShot, now: number) {
    const sh = this.replay!, x0 = s.target.c * CELL + CELL / 2, y0 = GY + Math.max(-1, s.target.r) * CELL + CELL / 2;
    const x1 = sh.c * CELL + CELL / 2, y1 = GY + sh.r * CELL + CELL / 2;
    this.slideAnim = { x0, y0, x1, y1, t0: now };
    this.state = 'rolling';
  }
  private replayStep(now: number) {
    const s = this.shot;
    if (this.state === 'falling' && this.fallAnim && s?.kind === 'gummy') {
      const a = this.fallAnim;
      if (now - a.t0 >= a.T) { this.fallAnim = null; this.placeGummy(s, this.replay!.c); }
    }
    if (this.state === 'rolling' && this.slideAnim && s?.kind === 'bomb') {
      const a = this.slideAnim, T = RM || (a.x0 === a.x1 && a.y0 === a.y1) ? 0 : 320;
      if (now - a.t0 >= T) {
        this.slideAnim = null;
        const sh = this.replay!;
        this.ripple = { x: a.x1, y: a.y1, at: now };
        this.fuse = { c: sh.c, r: sh.r, at: now, level: sh.lv! };
        this.state = 'stuck';
      }
    }
  }
  private planCpu(now: number) {
    const bomb = this.bombs.p2 > 0 ? this.bombTarget() : null;
    this.holding = bomb ? 'bomb' : 'gummy';
    let dx: number, dy: number;
    if (bomb) {
      // invert aimPoint: column from the sideways pull, row from the downward pull (half the max reaches the top)
      const tx = bomb.c * CELL + CELL / 2, ty = GY + bomb.r * CELL + CELL / 2;
      dx = (W / 2 - tx) * MAX_PULL / (W / 2);
      dy = Math.max(0, Math.min(1, (GY + BOARD_H - 4 - ty) / (BOARD_H + 18))) * MAX_PULL * 0.5;
    } else {
      // the CPU plays two-player games only (no stones); a stone would read as nobody's wall, so p4 (absent) stands in
      const col = getCpuMove(this.grid.map(row => row.map(v => (v === STONE ? 'p4' : v))), 'p2', 'p1', WIN_LEN);
      const tx = col * CELL + CELL / 2 + (Math.random() - 0.5) * CELL * 0.5;   // not always dead centre: the CPU can slip too
      dx = (W / 2 - tx) * SENS / CELL;
      dy = 24 + Math.random() * 16;
    }
    const pullMs = 300 + Math.random() * 150;
    const holdMs = bomb ? 300 + Math.random() * 900 : 100 + Math.random() * 150;   // the bomb's power depends on when it lets go
    this.grab = { ...HOME }; this.pointer = { ...HOME }; this.pointerId = null;
    this.drawStart = now; this.state = 'drawing';
    this.slip = null; this.flash = null;
    this.cpuPlan = { start: now, pullEnd: now + pullMs, releaseAt: now + pullMs + holdMs, dx, dy };
    this.sync();
  }
  // Bomb the person's gummy whose blast (one cell up/down/left/right) removes the most of their gummies
  private bombTarget(): { c: number; r: number } | null {
    let best: { c: number; r: number } | null = null, bestN = 0;
    for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) {
      if (this.grid[r][c] !== 'p1') continue;
      const n = blastCells(2, c, r).reduce((t, [rr, cc]) => t + (this.grid[rr][cc] === 'p1' ? 1 : this.grid[rr][cc] === 'p2' ? -1 : 0), 0);
      if (n > bestN) { bestN = n; best = { c, r }; }
    }
    return bestN >= 2 ? best : null;
  }

  // shown in the strip above the jar (drawTopStrip)
  /** Online 3–4: the held gummy hops once (0.45 s) when the turn comes back to this screen; none with reduced motion */
  private hopY(now: number) {
    const t = (now - this.myTurnAt) / 450;
    if (RM || !this.myTurnAt || t >= 1) return 0;
    return t < 0.35 ? 13 * easeOut(t / 0.35) : 13 * (1 - easeIn((t - 0.35) / 0.65));
  }
  private flashText(text: string) {
    this.flashDur = Math.min(2600, 900 + text.length * 70);
    this.flash = { text, at: performance.now() };
  }

  // ── Loop ───────────────────────────────────────────────────────────
  private loop = (now: number) => {
    // schedule first, so one bad frame can't freeze the game
    this.raf = requestAnimationFrame(this.loop);
    // fixed 60Hz physics so 120Hz screens don't run the game twice as fast
    this.acc += Math.min(100, now - (this.lastT || now)); this.lastT = now;
    while (this.acc >= 1000 / 60) {
      Engine.update(this.engine, 1000 / 60); this.acc -= 1000 / 60;
      if (this.explosion && this.state === 'exploding') this.explosion.frame++;
    }
    this.cpuStep(now);
    this.onlineStep(now);
    this.replayStep(now);
    const s = this.shot;
    if (this.state === 'falling' && this.body && s?.kind === 'gummy') {
      const v = this.body.velocity;
      if (Math.hypot(v.x, v.y) < 0.5 && Math.abs(this.body.angularVelocity) < 0.06) this.still++; else this.still = 0;
      if (this.still >= 10 || this.body.position.y > PAD_Y + 20 || now - this.fallStart > 3000) this.gummySettle(s);
    }
    if (this.state === 'rolling' && this.body && s?.kind === 'bomb') {
      const v = this.body.velocity;
      if (Math.hypot(v.x, v.y) < 0.25) this.still++; else this.still = 0;
      if (this.stickTo) this.bombStick(s, now);
      else if (this.still >= 18 || now - this.rollStart > 3000) this.bombSettle(s, now);
    }
    if (this.state === 'stuck' && this.fuse && s?.kind === 'bomb' && now - this.fuse.at > FUSE_MS) this.explode(s);
    if (this.state === 'exploding' && this.explosion && this.explosion.frame > 24) { this.afterExplosion(); this.explosion = null; }
    // 「きらん」 when the bomb's power enters the gold band (no sound while pulling — dropped 2026-10-27)
    if (this.state === 'drawing') {
      const inCore = this.holding === 'bomb' && this.isCore(this.chargePower(now));
      if (inCore && !this.wasInCore) sound.kiran();
      this.wasInCore = inCore;
    } else { stretchStop(); this.wasInCore = false; }
    this.draw(now);
    this.drawOverlay(now);
  };

  // ── Drawing ────────────────────────────────────────────────────────
  private draw(now: number) {
    const ctx = this.ctx, dpr = this.rdpr, ex = this.explosion;
    const shake = !RM && ex && ex.level === 4 && ex.frame < 16 ? Math.sin(ex.frame * 2.2) * 5 * (1 - ex.frame / 16) : 0;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H); ctx.setTransform(dpr, 0, 0, dpr, dpr * shake, 0);
    ctx.fillStyle = COLORS.bgTop; ctx.fillRect(0, 0, W, GY);
    ctx.fillStyle = COLORS.jar; ctx.fillRect(0, GY, W, BOARD_H);
    ctx.strokeStyle = COLORS.jarLine; ctx.lineWidth = 1;
    for (let c = 1; c < COLS; c++) { ctx.beginPath(); ctx.moveTo(c * CELL, GY); ctx.lineTo(c * CELL, PAD_Y); ctx.stroke(); }
    ctx.strokeStyle = COLORS.glass; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(1, GY); ctx.lineTo(1, PAD_Y); ctx.lineTo(W - 1, PAD_Y); ctx.lineTo(W - 1, GY); ctx.stroke();
    const winSet = new Set((this.winCells || []).map(([r, c]) => `${r}-${c}`));
    for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) {
      const p = this.grid[r][c]; if (!p) continue;
      if (winSet.has(`${r}-${c}`)) {
        ctx.save(); ctx.shadowBlur = 14; ctx.shadowColor = COLORS.accent; ctx.strokeStyle = COLORS.accent; ctx.lineWidth = 3;
        rr(ctx, c * CELL + 1, GY + r * CELL + 1, CELL - 2, CELL - 2, 10); ctx.stroke(); ctx.restore();
      }
      let gy = GY + r * CELL + 4;
      const from = this.settleAnim ? this.settleAnim.from[`${r}-${c}`] : undefined;
      if (from !== undefined) { const t = Math.min(1, (now - this.settleAnim!.at) / 260); gy = GY + (from + (r - from) * easeIn(t)) * CELL + 4; }
      const wi = this.winCells && this.winAt ? this.winCells.findIndex(([wr, wc]) => wr === r && wc === c) : -1;
      const pk = wi >= 0 ? this.popK(wi, now) : 0;
      if (pk > 0) {
        const cx = c * CELL + CELL / 2, cy = gy + BLOCK / 2;
        ctx.save(); ctx.translate(cx, cy); ctx.scale(1 + 0.25 * pk, 1 + 0.25 * pk); ctx.translate(-cx, -cy);
        cellBlock(ctx, c * CELL + 4, gy, BLOCK, p); ctx.restore();
      } else cellBlock(ctx, c * CELL + 4, gy, BLOCK, p);
    }
    this.drawTopStrip(now);
    this.drawIntro(now);
    this.drawPad(now);
    if (this.state === 'drawing') this.drawAim(now);
    this.drawFlight(now);
    this.drawEffects(now);
  }

  private drawPad(now: number) {
    const ctx = this.ctx;
    const pg = ctx.createLinearGradient(0, PAD_Y, 0, H); pg.addColorStop(0, '#24163A'); pg.addColorStop(1, '#1A1028');
    ctx.fillStyle = pg; ctx.fillRect(0, PAD_Y, W, PAD_H);
    // the launcher ring takes the colour of whoever's turn it is
    ctx.strokeStyle = this.gameOver ? 'rgba(234,217,255,0.35)' : TONE[this.current].base; ctx.lineWidth = 2;
    ctx.globalAlpha = this.gameOver ? 1 : 0.7;
    ctx.beginPath(); ctx.ellipse(HOME.x, HOME.y + 26, 70, 16, 0, 0, 7); ctx.stroke(); ctx.globalAlpha = 1;
    ctx.strokeStyle = 'rgba(234,217,255,0.35)';
    ctx.beginPath(); ctx.moveTo(HOME.x - 60, HOME.y); ctx.quadraticCurveTo(HOME.x, HOME.y + 18, HOME.x + 60, HOME.y); ctx.stroke();   // slack band
    ctx.fillStyle = 'rgba(234,217,255,0.5)';
    rr(ctx, HOME.x - 63, HOME.y - 2, 6, 24, 3); ctx.fill(); rr(ctx, HOME.x + 57, HOME.y - 2, 6, 24, 3); ctx.fill();
    if (now - this.padHintAt < 1200) {
      const k = (now - this.padHintAt) / 1200; ctx.strokeStyle = `rgba(255,225,77,${0.8 * (1 - k)})`; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.ellipse(HOME.x, HOME.y + 10, 80 + k * 20, 34 + k * 8, 0, 0, 7); ctx.stroke();
    }
    // whose turn it is, right where the eyes and finger are (the band at the top is out of sight)
    if (!this.gameOver) {
      const label = this.online && this.current === this.online.me ? ONLINE_TEXT.myTurn : `${this.names[this.current]}の ばん`, t = TONE[this.current];
      ctx.font = this.f(11); const tw = ctx.measureText(label).width, ph = 22 * this.fs;
      ctx.fillStyle = t.base; rr(ctx, 6, PAD_Y + 41 - ph / 2, tw + 16, ph, ph / 2); ctx.fill();
      ctx.fillStyle = LABEL_INK[this.current]; ctx.textAlign = 'left'; ctx.fillText(label, 14, PAD_Y + 41 + 4 * this.fs);
      if (this.online && !this.frozen) {
        // the clock sits right of the tag; on narrow boards (bigger text) it moves to the right edge so it never touches the launcher post
        let tx = 6 + tw + 16 + 6 + 11 * this.fs;
        if (tx + 13 * this.fs > HOME.x - 66) tx = W - 8 - 11 * this.fs;
        this.drawTimer(now, tx, PAD_Y + 41);
      }
      // 3–4 players: who throws after this one, under the turn tag (left edge, clear of the held gummy)
      // (only when this screen is next: the seat row at the top already shows everyone's order)
      if (this.online && this.players.length > 2 && this.nextActive(this.current) === this.online.me && this.current !== this.online.me) {
        ctx.font = this.f(10); ctx.fillStyle = 'rgba(234,217,255,0.75)'; ctx.textAlign = 'left';
        ctx.fillText(ONLINE_TEXT.next('あなた'), 10, PAD_Y + 41 + ph / 2 + 13 * this.fs);
      }
    }
    const nudge = now - this.cpuNudgeAt < 1200;
    if (nudge) {
      const k = (now - this.cpuNudgeAt) / 1200; ctx.strokeStyle = `rgba(255,59,92,${0.8 * (1 - k)})`; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.ellipse(HOME.x, HOME.y + 10, 80 + k * 20, 34 + k * 8, 0, 0, 7); ctx.stroke();
    }
    if (!this.gameOver && (this.state === 'idle' || this.isOtherTurn())) {
      ctx.fillStyle = nudge ? COLORS.fuse : COLORS.accent; ctx.font = this.f(13); ctx.textAlign = 'center';
      const msg = nudge ? (this.online ? ONLINE_TEXT.touchTheirTurn(this.names[this.current]) : 'いまは CPUの ばん だよ')
        : this.isOtherTurn() ? ''
        : now - this.padHintAt < 1500 ? 'したの グミを ひっぱってね'
        // the how-to line only until this device has thrown that kind once (2026-12-23 requirement A5 / たくやさん)
        : this.thrown[this.holding] ? ''
        : this.holding === 'bomb' ? 'ひいて、わの きんいろで はなす' : 'したに ひいて、ねらって はなす';
      if ((this.state === 'idle' && !this.introOn(now)) || nudge) ctx.fillText(msg, W / 2, PAD_Y + 95, W - 12);
    }
  }

  /** Seconds left in the current turn (online). The other screen's clock starts a little later, so theirs is only a guide. */
  timeLeft(now = performance.now()) { return Math.max(0, TURN_SEC - (now - this.turnStart) / 1000); }
  // Online: a small ring next to the turn label; the number shows only for the last 10 s (then it turns red)
  private drawTimer(now: number, cx: number, cy: number) {
    const ctx = this.ctx, left = this.timeLeft(now), mine = this.current === this.online!.me, r = 10 * this.fs;
    const busy = this.state !== 'idle' && this.state !== 'drawing';   // a throw is flying: the clock waits
    const low = left <= 10;
    ctx.save(); ctx.globalAlpha = mine ? 1 : 0.5;
    ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(255,255,255,0.18)';
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, 7); ctx.stroke();
    ctx.strokeStyle = low ? COLORS.fuse : COLORS.accent;
    ctx.beginPath(); ctx.arc(cx, cy, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * (busy ? 1 : left / TURN_SEC)); ctx.stroke();
    if (low && !busy) {
      ctx.fillStyle = COLORS.fuse; ctx.font = this.f(11); ctx.textAlign = 'center';
      ctx.fillText(String(Math.ceil(left)), cx, cy + 4 * this.fs);
    }
    ctx.restore();
  }

  private drawAim(now: number) {
    const ctx = this.ctx, a = this.aimPoint(now);
    if (this.holding === 'gummy') {
      const col = this.colOf(a.x), full = this.topEmpty(col) < 0;
      ctx.fillStyle = full ? 'rgba(255,59,92,0.15)' : TONE[this.current].base + '2E';
      ctx.fillRect(col * CELL, GY, CELL, BOARD_H);
      ctx.fillStyle = 'rgba(255,255,255,0.7)'; ctx.fillRect(col * CELL + CELL / 2 - 1, GY, 2, 10);   // column centre tick
      ctx.strokeStyle = COLORS.accent; ctx.lineWidth = 2; ctx.setLineDash([4, 4]);
      const landY = full ? GY + 30 : GY + this.topEmpty(col) * CELL;
      ctx.globalAlpha = 0.6; ctx.beginPath(); ctx.moveTo(a.x, GY - 8); ctx.lineTo(a.x, landY); ctx.stroke(); ctx.globalAlpha = 1; ctx.setLineDash([]);
      ctx.font = this.f(12); ctx.textAlign = 'center'; ctx.fillStyle = COLORS.accent; { const hw = ctx.measureText('はなす！').width / 2 + 4; ctx.fillText('はなす！', Math.max(hw, Math.min(W - hw, a.x)), 12); }
      ctx.beginPath(); ctx.moveTo(a.x - 6, GY - 14); ctx.lineTo(a.x + 6, GY - 14); ctx.lineTo(a.x, GY - 4); ctx.fill();
      if (!full) {
        const lr = this.topEmpty(col); ctx.strokeStyle = TONE[this.current].base; ctx.lineWidth = 2; ctx.setLineDash([4, 4]);
        rr(ctx, col * CELL + 4, GY + lr * CELL + 4, BLOCK, BLOCK, 8); ctx.stroke(); ctx.setLineDash([]);
      } else { ctx.fillStyle = COLORS.fuse; ctx.font = this.f(13); ctx.fillText('×', col * CELL + CELL / 2, GY + 20); }
    } else {
      const c = this.colOf(a.x), r = Math.floor((a.y - GY) / CELL);
      ctx.fillStyle = 'rgba(255,225,77,0.10)'; ctx.fillRect(c * CELL, GY, CELL, BOARD_H); if (r >= 0 && r < ROWS) ctx.fillRect(0, GY + r * CELL, W, CELL);
      const hitsGummy = r >= 0 && r < ROWS && !!this.grid[r][c];
      const col = hitsGummy ? COLORS.fuse : 'rgba(255,255,255,0.7)';
      // the reticle (2026-12-23 requirement A3): a ring round the cross fills with the power, the gold band sits on it,
      // and inside the band a second ring lights outside. The power shows only here: no power bar on the pad (たくやさん). Red over a gummy, white over an empty cell. No 「↓ おちる」.
      // the gold band always sits at the top under the ▼; where the power line starts moves with the band's draw each turn (たくやさん)
      const pw = this.chargePower(now), R = 20, a0 = -Math.PI / 2 - (this.coreLo + this.coreW / 2) * 2 * Math.PI;
      ctx.lineCap = 'butt';
      ctx.lineWidth = 5; ctx.strokeStyle = hitsGummy ? 'rgba(255,59,92,0.35)' : 'rgba(255,255,255,0.15)'; ctx.beginPath(); ctx.arc(a.x, a.y, R, 0, 7); ctx.stroke();
      ctx.lineWidth = 3; ctx.strokeStyle = '#FF7A6B'; ctx.beginPath(); ctx.arc(a.x, a.y, R, a0, a0 + pw * 2 * Math.PI); ctx.stroke();
      // the gold band sits on top of the power line, so it stays in sight after the line passes it (as on the old bar)
      ctx.lineWidth = 5; ctx.strokeStyle = 'rgba(255,225,77,0.95)'; ctx.beginPath(); ctx.arc(a.x, a.y, R, a0 + this.coreLo * 2 * Math.PI, a0 + (this.coreLo + this.coreW) * 2 * Math.PI); ctx.stroke();
      ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(a.x + Math.cos(a0) * R, a.y + Math.sin(a0) * R, 2.5, 0, 7); ctx.fill();   // where the line starts
      if (this.isCore(pw)) { ctx.lineWidth = 2; ctx.strokeStyle = '#FFF6B0'; ctx.beginPath(); ctx.arc(a.x, a.y, R + 5, 0, 7); ctx.stroke(); }
      { // ▼ above the ring, pointing down at the gold band: "let go here" (lemon with a white edge, like the old bar's ▼)
        const th = -Math.PI / 2, tr = R + 12;
        const ux = Math.cos(th), uy = Math.sin(th), tip = tr - 7, base = tr + 3;   // tip toward the ring, base outside
        ctx.fillStyle = COLORS.accent; ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.lineJoin = 'round';
        ctx.beginPath(); ctx.moveTo(a.x + ux * tip, a.y + uy * tip);
        ctx.lineTo(a.x + ux * base - uy * 6, a.y + uy * base + ux * 6); ctx.lineTo(a.x + ux * base + uy * 6, a.y + uy * base - ux * 6);
        ctx.closePath(); ctx.fill(); ctx.stroke();
      }
      ctx.lineCap = 'round'; ctx.lineWidth = 2; ctx.strokeStyle = col; ctx.beginPath();
      ctx.moveTo(a.x - 14, a.y); ctx.lineTo(a.x - 6, a.y); ctx.moveTo(a.x + 6, a.y); ctx.lineTo(a.x + 14, a.y);
      ctx.moveTo(a.x, a.y - 14); ctx.lineTo(a.x, a.y - 6); ctx.moveTo(a.x, a.y + 6); ctx.lineTo(a.x, a.y + 14); ctx.stroke();
    }
    if (!this.isArmed()) {
      ctx.fillStyle = COLORS.accent; ctx.font = this.f(13); ctx.textAlign = 'center';
      ctx.fillText(this.holding === 'gummy' ? 'すこし したに ひいてから はなす' : 'うえに もどして はなすと やめる', W / 2, PAD_Y + 96);
    }
  }

  private drawFlight(now: number) {
    const ctx = this.ctx, s = this.shot;
    if (this.state === 'flying' && s) {
      const T = s.kind === 'gummy' ? 300 : 520, t = Math.min(1, (now - s.t0) / T);
      if (s.kind === 'gummy') {
        const tx = s.aimX, ty = GY - CELL * 0.5;
        const x = s.sx + (tx - s.sx) * easeOut(t), y = s.sy + (ty - s.sy) * easeOut(t), size = CELL * 1.35 + (BLOCK - CELL * 1.35) * t;
        gummy(ctx, x - size / 2, y - size / 2, size, s.player);
        if (t >= 1) { if (this.replay) this.replayGummyArrive(s, now); else this.gummyArrive(s); }
      } else {
        const tgt = { x: s.target.c * CELL + CELL / 2, y: GY + Math.max(-1, s.target.r) * CELL + CELL / 2 };
        const sr = BOMB_R_FAR * (2.6 - 1.6 * t);
        ctx.fillStyle = `rgba(0,0,0,${0.12 + 0.3 * t})`; ctx.beginPath(); ctx.ellipse(tgt.x, tgt.y + 2, sr, sr * 0.8, 0, 0, 7); ctx.fill();
        const peak = Math.min(tgt.y - CELL * 1.2, s.sy - 40);
        const x = s.sx + (tgt.x - s.sx) * easeOut(t);
        const y = t < 0.6 ? s.sy + (peak - s.sy) * easeOut(t / 0.6) : peak + (tgt.y - peak) * easeIn((t - 0.6) / 0.4);
        bombShape(ctx, x, y, BOMB_R_NEAR + (BOMB_R_FAR - BOMB_R_NEAR) * t);
        if (t >= 1) { this.ripple = { x: tgt.x, y: tgt.y, at: now }; if (s.core) this.flashText('コア！'); if (this.replay) this.replayBombArrive(s, now); else this.bombArrive(s); }
      }
    }
    const fa = this.fallAnim;
    if (fa && this.state === 'falling' && s) {
      const t = fa.T ? Math.min(1, (now - fa.t0) / fa.T) : 1, e = easeIn(t);
      gummy(ctx, fa.x0 + (fa.x1 - fa.x0) * easeOut(t) - BLOCK / 2, fa.y0 + (fa.y1 - fa.y0) * e - BLOCK / 2, BLOCK, s.player);
    }
    const sa = this.slideAnim;
    if (sa && this.state === 'rolling') {
      const t = Math.min(1, (now - sa.t0) / 320), e = easeOut(t);
      bombShape(ctx, sa.x0 + (sa.x1 - sa.x0) * e, sa.y0 + (sa.y1 - sa.y0) * e, BOMB_R_FAR);
    }
    const b = this.body;
    if (b && this.state === 'falling' && s) { ctx.save(); ctx.translate(b.position.x, b.position.y); ctx.rotate(b.angle); gummy(ctx, -BLOCK / 2, -BLOCK / 2, BLOCK, s.player); ctx.restore(); }
    if (b && this.state === 'rolling') { ctx.save(); ctx.translate(b.position.x, b.position.y); ctx.rotate(b.angle); bombShape(ctx, 0, 0, BOMB_R_FAR); ctx.restore(); }
    const f = this.fuse;
    if (this.state === 'stuck' && f) {
      if (Math.floor((now - f.at) / 125) % 2 === 0) {   // blink the cells that will go
        ctx.strokeStyle = COLORS.fuse; ctx.lineWidth = 2;
        blastCells(f.level, f.c, f.r).forEach(([r0, c0]) => { rr(ctx, c0 * CELL + 2, GY + r0 * CELL + 2, CELL - 4, CELL - 4, 8); ctx.stroke(); });
      }
      const k = 1 + Math.sin((now - f.at) / 35) * 0.1;
      ctx.save(); ctx.translate(f.c * CELL + CELL / 2, GY + f.r * CELL + CELL / 2); ctx.scale(k, 2 - k); bombShape(ctx, 0, 0, BOMB_R_FAR); ctx.restore();
    }
  }

  private drawEffects(now: number) {
    const ctx = this.ctx;
    if (this.ripple && now - this.ripple.at < 300) {
      const k = (now - this.ripple.at) / 300; ctx.strokeStyle = `rgba(255,255,255,${0.5 * (1 - k)})`; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(this.ripple.x, this.ripple.y, 8 + k * 26, 0, 7); ctx.stroke();
    }
    const sl = this.slip;
    if (sl && now - sl.at < 1200) {
      ctx.save(); ctx.globalAlpha = 1 - (now - sl.at) / 1200; ctx.strokeStyle = COLORS.accent; ctx.lineWidth = 2;
      const fx = sl.from * CELL + CELL / 2, tx = sl.to * CELL + CELL / 2, ty = GY + sl.row * CELL + CELL / 2;
      const fy = sl.fromRow >= 0 ? GY + sl.fromRow * CELL + CELL / 2 : ty;
      if (sl.fromRow >= 0) { ctx.setLineDash([3, 3]); rr(ctx, sl.from * CELL + 4, GY + sl.fromRow * CELL + 4, BLOCK, BLOCK, 8); ctx.stroke(); ctx.setLineDash([]); }
      // arrow from the intended cell to where it landed (may be diagonal)
      const ang = Math.atan2(ty - fy, tx - fx), ex = tx - Math.cos(ang) * 12, ey = ty - Math.sin(ang) * 12;
      ctx.beginPath(); ctx.moveTo(fx, fy); ctx.lineTo(ex, ey); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(ex - Math.cos(ang - 0.5) * 7, ey - Math.sin(ang - 0.5) * 7); ctx.lineTo(ex, ey); ctx.lineTo(ex - Math.cos(ang + 0.5) * 7, ey - Math.sin(ang + 0.5) * 7); ctx.stroke();
      ctx.restore();
    }
    const exn = this.explosion;
    if (exn) {
      const f = exn.frame;
      // each gummy pops when the light reaches it
      exn.cells.forEach(({ rr: r0, cc, p }) => {
        if (!p) return;
        const d = Math.abs(r0 - exn.r) + Math.abs(cc - exn.c), k = (f - d * 2.5) / 8;
        if (k >= 1) return;
        const s2 = BLOCK * (k <= 0 ? 1 : 1 + k * 0.35);
        cellBlock(ctx, cc * CELL + CELL / 2 - s2 / 2, GY + r0 * CELL + CELL / 2 - s2 / 2, s2, p, k <= 0 ? 1 : 1 - k);
      });
      // light runs out from the centre along the cross, cell by cell
      const cx = exn.c * CELL + CELL / 2, cy = GY + exn.r * CELL + CELL / 2, fade = Math.max(0, 1 - f / 22);
      const reach = Math.min(ARM_LEN[exn.level], f / 2.5) * CELL + CELL * 0.5, thick = CELL * (exn.level === 4 ? 0.7 : 0.55);
      ctx.save(); ctx.globalAlpha = fade;
      const beam = (x1: number, y1: number) => {
        const g = ctx.createLinearGradient(cx, cy, x1, y1);
        g.addColorStop(0, 'rgba(255,246,176,1)'); g.addColorStop(0.5, 'rgba(255,225,77,0.9)'); g.addColorStop(1, 'rgba(255,59,92,0)'); ctx.fillStyle = g;
      };
      beam(cx + reach, cy); ctx.fillRect(cx, cy - thick / 2, reach, thick);
      beam(cx - reach, cy); ctx.fillRect(cx - reach, cy - thick / 2, reach, thick);
      beam(cx, cy + reach); ctx.fillRect(cx - thick / 2, cy, thick, reach);
      beam(cx, cy - reach); ctx.fillRect(cx - thick / 2, cy - reach, thick, reach);
      ctx.fillStyle = 'rgba(255,255,255,0.95)'; ctx.beginPath(); ctx.arc(cx, cy, Math.max(0, CELL * 0.45 * (1 - f / 24)), 0, 7); ctx.fill();
      ctx.restore();
    }
    this.drawShards(now);
  }

  // The strip above the jar holds one message at a time: what just happened, else the bomb you got, else the rule.
  // Nothing is written over the gummies (they stay readable).
  private drawTopStrip(now: number) {
    const ctx = this.ctx, fl = this.flash;
    const quiet = this.gameOver && this.winAt > 0 && now >= this.winAt + WIN_HOLD + 450;   // the win band has taken over
    const flashOn = !quiet && !!fl && now - fl.at < this.flashDur;
    const gotOn = !quiet && !!this.bombGotFor && now >= this.bombGotAt && now - this.bombGotAt < 1400;
    if (flashOn || gotOn) {
      const text = flashOn ? fl!.text : `${this.names[this.bombGotFor!]}、ばくだん ゲット！`;
      const k = flashOn ? Math.max(0, (now - fl!.at - (this.flashDur - 500)) / 500) : Math.max(0, (now - this.bombGotAt) / 1400 - 0.6) / 0.4;
      const pop = flashOn && !RM ? Math.max(0, 1 - (now - fl!.at) / 180) : 0;   // a small bounce when it appears
      ctx.save(); ctx.globalAlpha = 1 - k;
      ctx.fillStyle = 'rgba(43,27,61,0.85)'; ctx.fillRect(0, 0, W, GY);
      ctx.fillStyle = COLORS.accent; ctx.font = `${Math.round((17 + pop * 4) * this.fs)}px ${HEAD}`; ctx.textAlign = 'center';
      ctx.fillText(text, W / 2, GY - 8, W - 12); ctx.restore();
    }
    // nothing happening: the band stays empty (the win rule is shown once by the start show, A6)
  }

  private introOn(now: number) { const t = now - this.introAt - INTRO_DELAY; return t >= -INTRO_DELAY && t <= INTRO_END; }
  /** Start of each game: five gummies in a row + 「5つ ならべたら かち！」 in the middle of the jar, then gone (2026-12-23 A6) */
  private drawIntro(now: number) {
    const t = now - this.introAt - INTRO_DELAY; if (t < 0 || t > INTRO_END) return;
    const ctx = this.ctx, BW = W, out = Math.min(1, Math.max(0, (t - 1600) / 300)), cl = (v: number) => Math.max(0, Math.min(1, v));
    // whose colour: this screen's player online / vs CPU, the first thrower when passing one device around
    const me: SPlayer = this.online ? this.online.me : this.cpu ? 'p1' : this.current;
    ctx.save(); ctx.globalAlpha = (RM ? cl(t / 250) : 1) * (1 - out);
    const cy = GY + BOARD_H * 0.30;
    const gs = Math.round(CELL * 1.25), gap = Math.round(gs * 0.12), rowW = gs * 5 + gap * 4, rx = (BW - rowW) / 2, ry = cy - gs * 1.4;
    for (let i = 0; i < 5; i++) {
      const td = RM ? 1 : cl((t - i * 45) / 220); if (td <= 0) continue;
      const e = easeOutBack(td), y = ry - (1 - e) * BOARD_H * 0.35;
      const pt = (t - 320 - i * 60) / 120, puff = RM ? 1 : pt > 0 && pt < 1 ? 1 + 0.25 * Math.sin(pt * Math.PI) : 1;
      const sz = gs * puff * (RM ? 1 : 1 - out);
      gummy(ctx, rx + i * (gs + gap) + (gs - sz) / 2, y + (gs - sz) / 2, sz, me);
    }
    const big = Math.round(BW * 0.19), tsu = Math.round(big * 0.66), word = Math.round(BW * 0.085);
    ctx.font = `${big}px ${LOGO}`; const fiveW = ctx.measureText('5').width;
    ctx.font = `${tsu}px ${HEAD}`; const tsuW = ctx.measureText('つ').width;
    const lx = BW / 2 - (fiveW + tsuW + 4) / 2, ly = cy + big * 0.62;
    const tf = RM ? 1 : cl((t - 220) / 240);
    if (tf > 0) { const e = easeOutBack(tf); ctx.save(); ctx.translate(lx + fiveW / 2, ly - big * 0.35); ctx.rotate(-0.08); ctx.scale(e, e); glossyText(ctx, '5', -fiveW / 2, big * 0.35, big, LOGO); ctx.restore(); }
    hopLine(ctx, 'つ', lx + fiveW + 4 + tsuW / 2, ly, tsu, HEAD, t - 340);
    hopLine(ctx, 'ならべたら かち！', BW / 2, ly + word * 1.5, word, HEAD, t - 400, 30, 200);
    const tl = RM ? 1 : cl((t - 750) / 220);
    if (tl > 0) {
      const sm = Math.max(12, Math.round(word * 0.52)), yy = ly + word * 1.5 + sm * 1.9 + (1 - tl) * 6;
      ctx.save(); ctx.globalAlpha *= tl; ctx.font = `800 ${sm}px ${BODY}`; ctx.textAlign = 'center'; ctx.lineJoin = 'round';
      ctx.strokeStyle = '#2B1B3D'; ctx.lineWidth = 4; ctx.strokeText('たて・よこ・ななめ', BW / 2, yy);
      ctx.fillStyle = '#EAD9FF'; ctx.fillText('たて・よこ・ななめ', BW / 2, yy); ctx.restore();
    }
    ctx.restore();
  }

  private drawShards(now: number) {
    const ctx = this.ctx;
    for (let i = this.shards.length - 1; i >= 0; i--) {
      const d = this.shards[i], t = now - d.t0;
      if (t < 0) continue;
      if (t > d.life) { this.shards.splice(i, 1); continue; }
      const f = t / 16.67, x = d.x + d.vx * f, y = d.y + d.vy * f + 0.09 * f * f;
      ctx.save(); ctx.globalAlpha = 1 - Math.max(0, t / d.life - 0.6) / 0.4; ctx.translate(x, y); ctx.rotate(d.rot + d.vr * f);
      ctx.fillStyle = toneOf(d.p).base; rr(ctx, -d.s / 2, -d.s / 2, d.s, d.s, d.s * 0.3); ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,0.55)'; rr(ctx, -d.s / 2 + 1, -d.s / 2 + 1, d.s * 0.45, d.s * 0.25, 1); ctx.fill();
      ctx.restore();
    }
  }

  // Held object + rubber band on the full-screen overlay (top layer, never clipped by the board)
  private drawOverlay(now: number) {
    const fx = this.fx, fxCtx = this.fxCtx, dpr = this.dpr;
    const box = fx.getBoundingClientRect(), w = Math.round(box.width * dpr), h = Math.round(box.height * dpr);
    if (fx.width !== w || fx.height !== h) { fx.width = w; fx.height = h; }
    fxCtx.setTransform(1, 0, 0, 1, 0, 0); fxCtx.clearRect(0, 0, w, h);
    const r = this.cv.getBoundingClientRect(), k = r.width / W;
    this.drawConfetti(now, box, r, k);
    if (!((this.state === 'idle' && !this.gameOver) || this.state === 'drawing')) return;
    fxCtx.setTransform(dpr * k, 0, 0, dpr * k, dpr * (r.left - box.left), dpr * (r.top - box.top));
    this.ctx = fxCtx;
    try {
      const ctx = fxCtx, bomb = this.holding === 'bomb';
      const nearSize = bomb ? BOMB_R_NEAR : CELL * 1.35;
      // a held bomb's fuse fizzes (2026-12-23 requirement A3; a still picture with reduced motion)
      const drawHeld = (x: number, y: number, a = 1) => (bomb ? bombShape(ctx, x, y, BOMB_R_NEAR, a === 1 ? { now, still: RM } : undefined) : gummy(ctx, x - nearSize / 2, y - nearSize / 2, nearSize, this.current, a));
      ctx.strokeStyle = bomb ? 'rgba(255,59,92,0.85)' : TONE[this.current].light; ctx.lineCap = 'round';
      const pulled = (bx: number, by: number, len: number) => {
        ctx.lineWidth = 3 - Math.min(1, len / MAX_PULL);
        ctx.beginPath(); ctx.moveTo(HOME.x - 60, HOME.y); ctx.lineTo(bx, by); ctx.lineTo(HOME.x + 60, HOME.y); ctx.stroke();
        drawHeld(bx, by);
      };
      if (this.state === 'drawing') {
        const { dx, dy, len } = this.pullVec(), hx = HOME.x + dx * 0.55, hy = HOME.y + dy * 0.55;
        if (bomb && this.isArmed()) {   // a dotted arc from the held bomb up and over to where it lands (the dots drift toward it)
          const a = this.aimPoint(now), top = Math.min(hy, a.y) - 40, mx = (hx + a.x) / 2, off = RM ? 0 : ((now / 600) % 1) * 0.04;
          ctx.fillStyle = 'rgba(255,225,77,0.6)';
          for (let i = off; i <= 0.97; i += 0.04) {
            const px = (1 - i) * (1 - i) * hx + 2 * (1 - i) * i * mx + i * i * a.x, py = (1 - i) * (1 - i) * hy + 2 * (1 - i) * i * top + i * i * a.y;
            ctx.beginPath(); ctx.arc(px, py, 2, 0, 7); ctx.fill();
          }
        }
        pulled(hx, hy, len);
      } else {
        // the ghost finger only for the gummy: with a bomb the pull is already known, and the power bar's own demo shows the new part (2026-12-23 たくやさん)
        const demo = bomb || this.seen[this.holding] || this.isOtherTurn() || this.introOn(now) ? null : this.demoPose(now);
        if (demo && demo.press) {   // the ghost finger drags the gummy/bomb so the motion reads as "pull"
          pulled(HOME.x + (demo.x - HOME.x) * 0.55, HOME.y + (demo.y - HOME.y) * 0.55, 0);
        } else {
          // during the CPU's turn its gummy waits faded (not yours to grab) and shakes "no" if you touch it
          const cpuTurn = this.isOtherTurn(), nk = (now - this.cpuNudgeAt) / 400;
          // online: the opponent picked it up — it wobbles a little so "they are aiming now" reads
          const grab = this.isRemoteTurn() && this.remoteGrab && !RM;
          const shakeX = cpuTurn && nk < 1 && !RM ? Math.sin(nk * Math.PI * 6) * 5 * (1 - nk)
            : grab ? Math.sin((now - this.remoteGrabAt) / 70) * 2.5 : 0;
          ctx.globalAlpha = cpuTurn ? (grab ? 0.7 : 0.45) : 1;
          ctx.lineWidth = 3;
          ctx.beginPath(); ctx.moveTo(HOME.x - 60, HOME.y); ctx.quadraticCurveTo(HOME.x, HOME.y + 18, HOME.x + 60, HOME.y); ctx.stroke();
          drawHeld(HOME.x + shakeX, HOME.y + (RM || cpuTurn ? 0 : Math.sin(now / 260) * 2) - this.hopY(now), cpuTurn ? (grab ? 0.7 : 0.45) : 1);
          ctx.globalAlpha = 1;
        }
        if (demo) this.drawFinger(demo);
      }
    } finally { this.ctx = this.mainCtx; }
  }

  // Ghost finger for the first throw: press, pull down, slide sideways, let go
  private demoPose(now: number) {
    const T = 2400, t = (now % T) / T;
    const path = this.holding === 'gummy' ? [[0, 0], [0, 34], [-48, 38]] : [[0, 0], [-30, 40], [-30, 40]];
    let x = HOME.x, y = HOME.y, a: number, press = false;
    if (t < 0.12) a = t / 0.12;
    else if (t < 0.3) { a = 1; press = true; const k = easeOut((t - 0.12) / 0.18); x += path[1][0] * k; y += path[1][1] * k; }
    else if (t < 0.62) { a = 1; press = true; const k = easeOut((t - 0.3) / 0.32); x += path[1][0] + (path[2][0] - path[1][0]) * k; y += path[1][1] + (path[2][1] - path[1][1]) * k; }
    else if (t < 0.8) { a = 1 - (t - 0.62) / 0.18; x += path[2][0]; y += path[2][1] - (t - 0.62) * 60; }
    else return null;
    return { x, y, a, press, t };
  }
  private drawFinger({ x, y, a, press, t }: { x: number; y: number; a: number; press: boolean; t: number }) {
    const ctx = this.ctx;
    ctx.save(); ctx.globalAlpha = a * 0.9;
    ctx.fillStyle = press ? 'rgba(255,255,255,0.55)' : 'rgba(255,255,255,0.3)'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(x, y, press ? 13 : 16, 0, 7); ctx.fill(); ctx.stroke();
    if (t >= 0.62 && t < 0.8) { ctx.font = this.f(13); ctx.textAlign = 'center'; ctx.fillStyle = COLORS.accent; ctx.fillText('はなす！', x, y - 22); }
    ctx.restore();
  }
}

const HEAD = '"Mochiy Pop One", sans-serif';
const LOGO = '"Bagel Fat One", "Mochiy Pop One", sans-serif', BODY = '"M PLUS Rounded 1c", sans-serif';
const INTRO_DELAY = 150, INTRO_END = 1900;   // about 2 s in all (2026-12-23 たくやさん: 3.4 s was long)
const easeOutBack = (t: number) => { const c = 1.7; return 1 + (c + 1) * Math.pow(t - 1, 3) + c * Math.pow(t - 1, 2); };
/** lemon letters with a dark edge and a darker drop (the start show) */
function glossyText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, size: number, font: string) {
  ctx.font = `${size}px ${font}`; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic'; ctx.lineJoin = 'round';
  const lw = Math.min(8, size * 0.16), d = Math.min(5, size * 0.06);
  ctx.strokeStyle = '#2B1B3D'; ctx.lineWidth = lw; ctx.strokeText(text, x, y + d);
  ctx.fillStyle = '#B8960F'; ctx.fillText(text, x, y + d);
  ctx.strokeText(text, x, y); ctx.fillStyle = '#FFE14D'; ctx.fillText(text, x, y);
}
/** one letter at a time pops up (t = ms since this line started) */
function hopLine(ctx: CanvasRenderingContext2D, text: string, cx: number, by: number, size: number, font: string, t: number, step = 45, dur = 260) {
  ctx.font = `${size}px ${font}`;
  const chars = [...text], ws = chars.map(c => ctx.measureText(c).width), total = ws.reduce((a, b) => a + b, 0);
  let px = cx - total / 2;
  chars.forEach((c, i) => {
    const k = RM ? 1 : Math.max(0, Math.min(1, (t - i * step) / dur));
    if (k > 0) { const e = easeOutBack(k); ctx.save(); ctx.globalAlpha *= Math.min(1, k * 3); ctx.translate(px + ws[i] / 2, by); ctx.scale(e, e); ctx.translate(0, (1 - e) * -size * 0.3); glossyText(ctx, c, -ws[i] / 2, 0, size, font); ctx.restore(); }
    px += ws[i];
  });
}
