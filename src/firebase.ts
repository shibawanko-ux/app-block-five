import { initializeApp } from 'firebase/app';
import {
  getDatabase, connectDatabaseEmulator, ref, push, runTransaction,
  onValue, onChildAdded, onDisconnect, serverTimestamp,
} from 'firebase/database';
import type { OnDisconnect } from 'firebase/database';
import type { Player, PlayerCount } from './types';
import { colsFor, makeStones } from './sling/rules';

const app = initializeApp({
  apiKey:            import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain:        import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  databaseURL:       import.meta.env.VITE_FIREBASE_DATABASE_URL,
  projectId:         import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket:     import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId:             import.meta.env.VITE_FIREBASE_APP_ID,
});

export const db = getDatabase(app);

// Local test DB (Firebase Emulator). Only in `npm run dev` with VITE_USE_DB_EMULATOR=1; never in production builds.
if (import.meta.env.DEV && import.meta.env.VITE_USE_DB_EMULATOR === '1') {
  connectDatabaseEmulator(db, '127.0.0.1', 9000);
}

// ── Room data shape (v4, 2026-12-06: pull controls for 2–4; v3 = pull for 2, v2 = drop controls) ──────────────────────────────
// rooms/{5-digit code}/
//   meta:   { v: 4, playerCount (seats: always 4), players? (who plays, set at start), status, endReason?, endBy?, createdAt }
//   seats:  { p1: { cid, online }, p2: ..., }
//   events: { <push key>: RoomEvent }   — appended, never overwritten (start, grab)
//   moves:  { <turn>: MoveRec }         — one per move number, first writer wins (shot / skip / out)
// Older rooms (v1–v3) are never joined by this version, and v4 rooms refuse older pages.

export type RoomStatus = 'waiting' | 'playing' | 'ended';
/** gone = did not come back within 30 s / left = pressed quit / stall = turn never finished / desync = boards disagree */
export type EndReason = 'gone' | 'left' | 'stall' | 'desync';

export interface RoomMeta {
  v: 4;
  playerCount: PlayerCount;
  players?: Player[];
  stones?: string;     // 3–4 players: grey stone heights per column ('1'/'2'), chosen by the host at start; missing = none
  out?: Partial<Record<Player, 'gone' | 'left'>>;   // 3–4 players: who left (their next turn is filled with an out move; the rest play on)
  status: RoomStatus;
  endReason?: EndReason;
  endBy?: Player;
  createdAt: number;
}
export interface Seat { cid: string; online: boolean }
export type Seats = Partial<Record<Player, Seat>>;

export interface RoomEvent {
  type: 'drop' | 'settle' | 'bomb' | 'start' | 'skip' | 'shot' | 'grab';
  player: Player;
  cid: string;          // the tab that sent it (own events are skipped on receipt)
  turn: number;         // move number; drop and settle of one move share it
  x?: number;           // drop: pixel X
  col?: number;         // settle/bomb: column
  row?: number;         // settle/bomb: row
  timeout?: boolean;    // settle: true if auto-dropped
  playerCount?: PlayerCount; // start event
  players?: Player[];   // start event: who plays, in seat order
  stones?: string;      // start event: grey stones (same as meta.stones)
  shot?: ShotData;      // shot: what the thrower's physics decided
  on?: boolean;         // grab: true = picked up the gummy/bomb, false = put it back without throwing
  ts?: object | number;
}

/**
 * The result of one throw, decided by the thrower's physics (it uses random numbers, so the other
 * screen never re-runs it). The receiver replays the picture and checks the board with the rules.
 */
export interface ShotData {
  kind: 'gummy' | 'bomb';
  ax: number;           // gummy: x it was let go at / bomb: aim point x (canvas units)
  ay?: number;          // bomb: aim point y
  tc: number;           // gummy: aimed column / bomb: target column
  tr?: number;          // bomb: target row (-1 = above the jar)
  c: number;            // gummy: column it landed in / bomb: column it went off in
  r: number;            // gummy: row it landed in / bomb: row it went off in
  core?: boolean;       // bomb: hit the gold band
  lv?: 1 | 2 | 3 | 4;   // bomb: blast level
  grid: string;         // the board after the throw, rows × columns chars (100 / 110 / 120: '.', '1'–'4'), row 0 first
}

/** One id per page load. A reload is a new player (no rejoin), so memory is enough. */
const CID: string = (() => {
  try { return crypto.randomUUID(); } catch { return `c${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`; }
})();
export function getCid(): string { return CID; }

const ROLES: Player[] = ['p1', 'p2', 'p3', 'p4'];
export const rolesFor = (playerCount: PlayerCount): Player[] => ROLES.slice(0, playerCount);

export function generateRoomCode(): string {
  return String(Math.floor(10000 + Math.random() * 90000));
}

export const MSG_NOT_FOUND = 'へやが みつからないよ';
export const MSG_PLAYING = 'この へやは いま あそんでいるところだよ';
export const MSG_FULL = 'この へやは いっぱいだよ';

/** Create a new room as host (P1). Only writes when the code is free; retries with a new code. */
export async function createRoom(playerCount: PlayerCount = 4): Promise<string> {
  for (let i = 0; i < 5; i++) {
    const code = generateRoomCode();
    const res = await runTransaction(ref(db, `rooms/${code}`), (cur) => {
      if (cur !== null) return;            // taken: abort, try another code
      return {
        meta: { v: 4, playerCount, status: 'waiting', createdAt: Date.now() },
        seats: { p1: { cid: CID, online: true } },
      };
    }, { applyLocally: false });
    if (res.committed && res.snapshot.child('seats/p1/cid').val() === CID) return code;
  }
  throw new Error('create failed');
}

/** Join a waiting room. Takes one free seat atomically. Returns the role (p2..p4). */
export async function joinRoom(code: string): Promise<Player> {
  let role: Player | null = null;
  let fail = MSG_NOT_FOUND;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await runTransaction(ref(db, `rooms/${code}`), (cur: any) => {
    role = null;
    fail = MSG_NOT_FOUND;
    // The first pass may run on an empty local cache: write "nothing" so the server
    // compares and re-runs with the real room if there is one.
    if (cur === null) return null;
    const meta = cur.meta as RoomMeta | undefined;
    if (!meta || meta.v !== 4) return;                      // not a v4 room (older page or older room)
    if (meta.status === 'playing') { fail = MSG_PLAYING; return; }
    if (meta.status !== 'waiting') return;
    const seats: Seats = cur.seats ?? {};
    if (!seats.p1 || !seats.p1.online) return;              // host is gone
    // Already seated (a second tap while the first join was in flight): keep that seat
    const mine = rolesFor(meta.playerCount).find(p => seats[p]?.cid === CID);
    if (mine) { role = mine; return cur; }
    for (const p of rolesFor(meta.playerCount).slice(1)) {
      if (!seats[p]) {
        seats[p] = { cid: CID, online: true };
        role = p;
        return { ...cur, seats };
      }
    }
    fail = MSG_FULL;
    return;
  }, { applyLocally: false });
  if (res.committed && role && res.snapshot.child(`seats/${role}/cid`).val() === CID) return role;
  throw new Error(fail);
}

// ── Events ───────────────────────────────────────────────────────────────────

function sendEvent(code: string, ev: Omit<RoomEvent, 'cid' | 'ts'>): Promise<void> {
  // Firebase rejects undefined values, also inside the shot: drop them (JSON leaves them out)
  const clean = JSON.parse(JSON.stringify(ev));
  return push(ref(db, `rooms/${code}/events`), { ...clean, cid: CID, ts: serverTimestamp() }).then(() => {});
}

/**
 * One move per move number. Whoever writes rooms/{code}/moves/{turn} first decides what happened in that move,
 * so every screen sees the same sequence even when a reconnecting tab sends a throw late.
 * out = that player had left: their turn is spent and they no longer count (written by any player whose turn it is not).
 */
export interface MoveRec {
  type: 'shot' | 'skip' | 'out';
  player: Player;       // whose turn it is
  by?: Player;          // out: the seat that wrote it
  cid: string;
  turn: number;
  shot?: ShotData;
}

/** Write the move for `turn` only if nobody has, and only while the game is on (a late write never brings back a
 *  removed room or lands after the end). ok = ours is there; taken = what is there now; ended = the game is not on. */
export async function claimMove(code: string, turn: number, mv: Omit<MoveRec, 'cid' | 'turn'>): Promise<{ ok: boolean; taken: MoveRec | null; ended: boolean }> {
  const rec = JSON.parse(JSON.stringify({ ...mv, turn, cid: CID }));   // Firebase rejects undefined values
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await runTransaction(ref(db, `rooms/${code}`), (cur: any) => {
    if (cur === null) return null;     // the first pass may run on an empty cache: the server re-runs with the real room
    if (!cur.meta || cur.meta.status !== 'playing') return;
    if (cur.moves?.[turn] != null) return;
    return { ...cur, moves: { ...(cur.moves ?? {}), [turn]: rec } };
  }, { applyLocally: false });
  const taken = res.snapshot.child(`moves/${turn}`).val() as MoveRec | null;
  const ok = !!taken && taken.cid === CID && taken.type === mv.type && taken.player === mv.player;
  const ended = !ok && res.snapshot.child('meta/status').val() !== 'playing';
  return { ok, taken, ended };
}

/** Every move in move order, own ones included (the board skips moves it has already applied). */
export function subscribeMoves(code: string, cb: (mv: MoveRec) => void): () => void {
  return onChildAdded(ref(db, `rooms/${code}/moves`), snap => {
    const v = snap.val() as MoveRec | null;
    if (v && typeof v === 'object' && snap.key === String(v.turn)) cb(v);
  });
}

export const emitGrab = (code: string, player: Player, turn: number, on: boolean) =>
  sendEvent(code, { type: 'grab', player, turn, on });
export const emitDrop = (code: string, player: Player, turn: number, x: number) =>
  sendEvent(code, { type: 'drop', player, turn, x });
export const emitSettle = (code: string, player: Player, turn: number, col: number, row: number, timeout = false) =>
  sendEvent(code, { type: 'settle', player, turn, col, row, timeout });
export const emitBomb = (code: string, player: Player, turn: number, col: number, row: number) =>
  sendEvent(code, { type: 'bomb', player, turn, col, row });
export const emitSkip = (code: string, player: Player, turn: number) =>
  sendEvent(code, { type: 'skip', player, turn });

/** Host only: flip the room to playing and post the start event in one transaction —
 *  only while it is still waiting, the host is online and at least 2 seats are online.
 *  The players are the seats online at that moment, in seat order. Resolves them if it started (null if not). */
export async function startGame(code: string, withStones = true): Promise<{ players: Player[]; stones: string } | null> {
  const key = push(ref(db, `rooms/${code}/events`)).key!;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await runTransaction(ref(db, `rooms/${code}`), (cur: any) => {
    if (cur === null) return null;
    if (!cur.meta || cur.meta.status !== 'waiting') return;
    const seats: Seats = cur.seats ?? {};
    if (seats.p1?.cid !== CID) return;
    const players = rolesFor(cur.meta.playerCount).filter(p => seats[p]?.online);
    if (players.length < 2 || players[0] !== 'p1') return;
    // 3–4 players: the host picks the stones once, so every screen starts on the same board (none with 2, or when switched off)
    const stones = withStones && players.length > 2 ? makeStones(colsFor(players.length)) : '';
    return {
      ...cur,
      meta: { ...cur.meta, status: 'playing', players, ...(stones ? { stones } : {}) },
      events: { ...(cur.events ?? {}), [key]: { type: 'start', player: 'p1', cid: CID, turn: 0, playerCount: players.length, players, ...(stones ? { stones } : {}), ts: Date.now() } },
    };
  }, { applyLocally: false });
  const ok = res.committed && res.snapshot.child('meta/status').val() === 'playing' && res.snapshot.child(`events/${key}`).exists();
  return ok ? { players: res.snapshot.child('meta/players').val() as Player[], stones: (res.snapshot.child('meta/stones').val() as string | null) ?? '' } : null;
}

/** Every event in order, including the ones sent while this tab was offline. */
export function subscribeEvents(code: string, cb: (ev: RoomEvent) => void): () => void {
  return onChildAdded(ref(db, `rooms/${code}/events`), snap => {
    const ev = snap.val() as RoomEvent | null;
    if (ev && ev.cid !== CID) cb(ev);
  });
}

/** meta (null = the room was removed) */
export function subscribeMeta(code: string, cb: (meta: RoomMeta | null) => void): () => void {
  return onValue(ref(db, `rooms/${code}/meta`), snap => cb(snap.exists() ? snap.val() as RoomMeta : null));
}

export function subscribeSeats(code: string, cb: (seats: Seats) => void): () => void {
  return onValue(ref(db, `rooms/${code}/seats`), snap => cb((snap.val() ?? {}) as Seats));
}

/** Decide the end once: only the first writer wins (playing → ended).
 *  For 'gone' the seat must still be offline at that moment, so a player who just came back is not ended. */
export function endGame(code: string, reason: EndReason, by: Player): Promise<void> {
  if (reason === 'gone') {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return runTransaction(ref(db, `rooms/${code}`), (cur: any) => {
      if (cur === null) return null;
      if (!cur.meta || cur.meta.status !== 'playing') return;
      if (cur.seats?.[by]?.online) return;
      return { ...cur, meta: { ...cur.meta, status: 'ended', endReason: reason, endBy: by } };
    }, { applyLocally: false }).then(() => {});
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return runTransaction(ref(db, `rooms/${code}/meta`), (cur: any) => {
    if (cur === null) return null;              // see joinRoom: let the server re-run with the real value
    if (cur.status !== 'playing') return;
    return { ...cur, status: 'ended', endReason: reason, endBy: by };
  }, { applyLocally: false }).then(() => {});
}

/** 3–4 players: record once that `who` left (gone = still offline after the grace / left = pressed quit).
 *  Only a flag: the move is spent when their turn comes (see claimMove), so every screen skips it at the same move.
 *  When only one player would be left, the game ends instead (endReason = why the last other one left).
 *  Resolves true if this call recorded it (false: already recorded, came back, or the game is over). */
export async function setOut(code: string, who: Player, by: Player, reason: 'gone' | 'left'): Promise<boolean> {
  let mine = false;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await runTransaction(ref(db, `rooms/${code}`), (cur: any) => {
    mine = false;
    if (cur === null) return null;
    const next = withOut(cur, who, by, reason);
    if (!next) return;
    mine = true;
    return next;
  }, { applyLocally: false });
  return res.committed && mine && res.snapshot.child(`meta/out/${who}`).val() === reason;
}

/** The room with `who` marked out, or null if that is not allowed now. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function withOut(cur: any, who: Player, by: Player, reason: 'gone' | 'left'): any {
  const meta = cur.meta as RoomMeta | undefined;
  if (!meta || meta.status !== 'playing' || !meta.players || meta.players.length < 3) return null;
  if (!meta.players.includes(who) || !meta.players.includes(by) || meta.out?.[who] || meta.out?.[by]) return null;
  if (cur.seats?.[by]?.cid !== CID) return null;
  if (reason === 'left' && by !== who) return null;               // only the player themself quits
  if (reason === 'gone' && cur.seats?.[who]?.online) return null;  // came back meanwhile
  const out = { ...(meta.out ?? {}), [who]: reason };
  const left = meta.players.filter(p => !out[p]);
  const nextMeta = left.length <= 1 ? { ...meta, out, status: 'ended', endReason: reason, endBy: who } : { ...meta, out };
  return { ...cur, meta: nextMeta };
}

// ── Presence ─────────────────────────────────────────────────────────────────

export interface Presence {
  /** Call when the room status changes: waiting = seat is removed on disconnect, playing = marked offline. */
  setStatus: (status: RoomStatus) => void;
  /** Cancel the disconnect hook and stop watching. Call before leaving and when the room ends or is removed. */
  stop: () => Promise<void>;
}

/** Keep this player's seat online: re-register the disconnect hook and re-mark online on every reconnect.
 *  onConn(true/false) reports this tab's own connection (the first false at start-up is not reported). */
export function startPresence(
  code: string,
  player: Player,
  initialStatus: RoomStatus,
  onConn: (connected: boolean) => void,
  onLost: () => void = () => {},
): Presence {
  const seatPath = `rooms/${code}/seats/${player}`;
  let status: RoomStatus = initialStatus;
  let connected = false;
  let everConnected = false;
  let stopped = false;
  let lost = false;
  let hook: OnDisconnect | null = null;

  // Each connection gets a generation. Registration calls of one connection are chained, so a status
  // change never overlaps an earlier call; a new connection (or stop) starts a fresh chain and makes any
  // work still in flight from an older one give up — its acknowledgement may never come back.
  let gen = 0;
  let chain: Promise<void> = Promise.resolve();
  const register = (): Promise<void> => {
    const g = gen;
    chain = chain.then(() => registerNow(g), () => registerNow(g));
    return chain;
  };
  const current = (g: number) => g === gen && !stopped && !lost && connected;
  const registerNow = async (g: number) => {
    if (!current(g)) return;
    if (hook) { const old = hook; hook = null; try { await old.cancel(); } catch { /* offline */ } }
    if (!current(g) || status === 'ended') return;
    // Guests leave the seat free while waiting; during play the seat stays and is marked offline
    const h = status === 'waiting' && player !== 'p1'
      ? onDisconnect(ref(db, seatPath))
      : onDisconnect(ref(db, `${seatPath}/online`));
    if (status === 'waiting' && player !== 'p1') await h.remove(); else await h.set(false);
    if (!current(g)) { h.cancel().catch(() => {}); return; }   // left or reconnected meanwhile: do not keep it
    hook = h;
  };

  /** Re-mark the seat online. Resolves false if the seat now belongs to someone else (or is gone). */
  const markOnline = async (): Promise<boolean> => {
    if (status === 'waiting') {
      // The seat may have been removed while offline: take it back if it is still free
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const res = await runTransaction(ref(db, `rooms/${code}`), (cur: any) => {
        if (cur === null) return null;
        if (!cur.meta || cur.meta.status !== 'waiting') return;
        const seat: Seat | undefined = cur.seats?.[player];
        if (seat && seat.cid !== CID) return;
        if (seat && seat.online) return;
        return { ...cur, seats: { ...(cur.seats ?? {}), [player]: { cid: CID, online: true } } };
      }, { applyLocally: false });
      const seat = res.snapshot.child(`seats/${player}`).val() as Seat | null;
      const st = res.snapshot.child('meta/status').val();
      if (st && st !== 'waiting') return true;            // started meanwhile: meta handles it
      return !!seat && seat.cid === CID;
    }
    if (status === 'playing') {
      // Only touch an existing seat of ours, so a removed room never comes back
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const res = await runTransaction(ref(db, seatPath), (cur: any) => {
        if (cur === null) return null;
        if (cur.cid !== CID || cur.online) return;
        return { ...cur, online: true };
      }, { applyLocally: false });
      const seat = res.snapshot.val() as Seat | null;
      return !!seat && seat.cid === CID;
    }
    return true;
  };

  const unsub = onValue(ref(db, '.info/connected'), snap => {
    if (stopped) return;
    const c = snap.val() === true;
    connected = c;
    gen++;
    chain = Promise.resolve();
    if (!c) {
      hook = null;                      // the server fires or drops hooks of the old connection
      if (everConnected) onConn(false);
      return;
    }
    const g = gen;
    const first = !everConnected;
    everConnected = true;
    if (!first) onConn(true);
    // Confirm the seat is still ours before arming the disconnect hook on it,
    // so a stale tab never removes the seat of the player who replaced it
    markOnline().then(owned => {
      if (g !== gen || stopped) return;
      if (!owned) { lost = true; onLost(); return; }
      return register();
    }).catch(() => { /* retried on the next reconnect */ });
  });

  return {
    setStatus: (s: RoomStatus) => {
      if (stopped || s === status) return;
      status = s;
      register().catch(() => {});
    },
    stop: async () => {
      if (stopped) return;
      stopped = true;
      gen++;
      unsub();
      const h = hook;
      hook = null;
      if (h) { try { await h.cancel(); } catch { /* offline: the hook only writes to our own seat */ } }
    },
  };
}

/** Leave the room, deciding from the room as it is on the server:
 *  - 3–4 players playing: this player is out, the others play on (the host too: the room stays)
 *  - 2 players playing: the host removes the room, a guest ends the game
 *  - waiting: the host removes the room, a guest frees the seat
 *  - ended: the host of a 2-player room removes it; otherwise it stays
 *  'result' = this tab is showing a win/draw: the room stays, so a player still catching up can see the deciding move. */
export async function leaveRoom(code: string, player: Player, status: RoomStatus | 'over' | 'result'): Promise<void> {
  if (status === 'result') return;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await runTransaction(ref(db, `rooms/${code}`), (cur: any) => {
    if (cur === null) return null;
    const meta = cur.meta as RoomMeta | undefined;
    if (!meta) return;
    const multi = !!meta.players && meta.players.length > 2;
    if (meta.status === 'playing') {
      if (multi) return withOut(cur, player, player, 'left') ?? undefined;
      if (player === 'p1') return null;                                       // remove the room
      if (cur.seats?.[player]?.cid !== CID || (meta.players && !meta.players.includes(player))) return;
      return { ...cur, meta: { ...meta, status: 'ended', endReason: 'left', endBy: player } };
    }
    if (meta.status === 'waiting') {
      if (player === 'p1') return cur.seats?.p1?.cid === CID ? null : undefined;
      if (cur.seats?.[player]?.cid !== CID) return;
      const seats = { ...cur.seats };
      delete seats[player];
      return { ...cur, seats };
    }
    if (player === 'p1' && !multi && cur.seats?.p1?.cid === CID) return null;   // ended 2-player room
    return;
  }, { applyLocally: false });
}
