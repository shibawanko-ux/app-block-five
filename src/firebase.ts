import { initializeApp } from 'firebase/app';
import {
  getDatabase, connectDatabaseEmulator, ref, push, remove, runTransaction,
  onValue, onChildAdded, onDisconnect, serverTimestamp,
} from 'firebase/database';
import type { OnDisconnect } from 'firebase/database';
import type { Player, PlayerCount } from './types';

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

// ── Room data shape (v3, 2026-12-06: online uses the pull controls; v2 = drop controls) ──────────────────────────────────────────
// rooms/{5-digit code}/
//   meta:   { v: 3, playerCount (always 2), status, endReason?, endBy?, createdAt }
//   seats:  { p1: { cid, online }, p2: ..., }
//   events: { <push key>: RoomEvent }   — appended, never overwritten
// Older rooms (v1 4-digit, v2 drop controls) are never joined by this version, and v3 rooms refuse older pages.

export type RoomStatus = 'waiting' | 'playing' | 'ended';
/** gone = did not come back within 30 s / left = pressed quit / stall = turn never finished / desync = boards disagree */
export type EndReason = 'gone' | 'left' | 'stall' | 'desync';

export interface RoomMeta {
  v: 3;
  playerCount: PlayerCount;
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
  grid: string;         // the board after the throw, 100 chars ('.', '1', '2'), row 0 first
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
export async function createRoom(playerCount: PlayerCount = 2): Promise<string> {
  for (let i = 0; i < 5; i++) {
    const code = generateRoomCode();
    const res = await runTransaction(ref(db, `rooms/${code}`), (cur) => {
      if (cur !== null) return;            // taken: abort, try another code
      return {
        meta: { v: 3, playerCount, status: 'waiting', createdAt: Date.now() },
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
    if (!meta || meta.v !== 3) return;                      // not a v3 room (older page or older room)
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

export const emitShot = (code: string, player: Player, turn: number, shot: ShotData) =>
  sendEvent(code, { type: 'shot', player, turn, shot });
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
 *  only while it is still waiting and every seat is filled and online. Resolves true if it started. */
export async function startGame(code: string, playerCount: PlayerCount): Promise<boolean> {
  const key = push(ref(db, `rooms/${code}/events`)).key!;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await runTransaction(ref(db, `rooms/${code}`), (cur: any) => {
    if (cur === null) return null;
    if (!cur.meta || cur.meta.status !== 'waiting') return;
    const seats: Seats = cur.seats ?? {};
    if (!rolesFor(playerCount).every(p => seats[p]?.online)) return;
    return {
      ...cur,
      meta: { ...cur.meta, status: 'playing' },
      events: { ...(cur.events ?? {}), [key]: { type: 'start', player: 'p1', cid: CID, turn: 0, playerCount, ts: Date.now() } },
    };
  }, { applyLocally: false });
  return res.committed && res.snapshot.child('meta/status').val() === 'playing' && res.snapshot.child(`events/${key}`).exists();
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

/** Leave the room. Host: remove the room. Guest: free the seat while waiting, end the game while playing. */
/** 'result' = this tab is showing a win/draw; 'over' = this tab is showing an end message. */
export async function leaveRoom(code: string, player: Player, status: RoomStatus | 'over' | 'result'): Promise<void> {
  // After a win/draw the room stays, so a player still catching up (e.g. reconnecting) can see the deciding move
  if (status === 'result') return;
  if (player === 'p1') {
    await remove(ref(db, `rooms/${code}`));
    return;
  }
  if (status === 'waiting') {
    // Free the seat only while still waiting; if the game has just started, end it instead
    let started = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await runTransaction(ref(db, `rooms/${code}`), (cur: any) => {
      started = false;
      if (cur === null) return null;
      if (!cur.meta) return;
      if (cur.meta.status === 'playing') { started = true; return; }
      if (cur.meta.status !== 'waiting' || cur.seats?.[player]?.cid !== CID) return;
      const seats = { ...cur.seats };
      delete seats[player];
      return { ...cur, seats };
    }, { applyLocally: false });
    if (started) await endGame(code, 'left', player);
  } else if (status === 'playing') {
    await endGame(code, 'left', player);
  }
}
