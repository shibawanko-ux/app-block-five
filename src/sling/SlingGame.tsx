// "Pull everything" play screen for two people on one device (DESIGN.md §4–5).
import { useEffect, useRef, useState } from 'react';
import { COLORS as THEME, FONTS } from '../theme';
import { CELL, H, ONLINE_TEXT, RM, SlingEngine, WIN_HOLD, type OnlineLink, type SlingUi } from './engine';
import { HEART_SVG, MARK_EDGE, MARK_INK, TRI_PTS, markWidth, starPath } from './draw';
import MuteButton from './MuteButton';
import { unlock } from './sound';
import { NAME, colsFor, type SPlayer } from './rules';


const TONE = { p1: THEME.p1, p2: THEME.p2, p3: THEME.p3, p4: THEME.p4 };
const SOFT = THEME.soft;
const hexA = (hex: string, a: number) => hex + Math.round(a * 255).toString(16).padStart(2, '0');

export function PlayerChip({ player, size }: { player: SPlayer; size: number }) {
  const t = TONE[player];
  return (
    <span style={{
      width: size, height: size, borderRadius: '30%', flexShrink: 0, display: 'inline-grid', placeItems: 'center',
      background: `linear-gradient(160deg, ${t.light}, ${t.base} 55%, ${t.deep})`,
      boxShadow: 'inset 0 -3px 0 rgba(0,0,0,0.22), inset 0 2px 0 rgba(255,255,255,0.35)',
    }}>
      {(() => {   // same mark as the board: a white line with a thin dark edge (draw.ts gummy)
        const u = size * 0.3, w = markWidth(size) / u, e = (markWidth(size) + 2) / u;
        const d = player === 'p1' ? 'M0.63 0A0.63 0.63 0 1 1 -0.63 0A0.63 0.63 0 1 1 0.63 0Z'
          : player === 'p2' ? starPath(0.95, 0.42) : player === 'p3' ? 'M' + TRI_PTS.map(([x, y]) => `${x * 0.9} ${y * 0.9}`).join('L') + 'Z' : HEART_SVG;
        return (
          <svg width={size * 0.6} height={size * 0.6} viewBox="-1 -1 2 2" aria-hidden style={{ overflow: 'visible' }}>
            <path d={d} fill="none" stroke={MARK_EDGE} strokeWidth={e} strokeLinejoin="round" />
            <path d={d} fill="none" stroke={MARK_INK[player]} strokeWidth={w} strokeLinejoin="round" />
          </svg>
        );
      })()}
    </span>
  );
}

// Board width in CSS px: as wide as the screen allows, up to 560. The space left for the band and the bottom
// bar/result card grows with the board (≈60 + 200·k px), which gives the 0.49 factor on the height.
function boardWidth() {
  const vw = window.innerWidth, vh = window.innerHeight;
  return Math.max(200, Math.floor(Math.min(560, vw - 32, (vh - 60) * 0.49)));
}

const holdingBombOf = (ui: SlingUi) => ui.holding === 'bomb';

/** Ring round the bomb button: n arcs, the first `filled` lemon (each one turns in 200 ms) */
function BombRing({ n, filled, size }: { n: number; filled: number; size: number }) {
  const R = 28, gap = 0.12, p = (a: number) => `${(32 + R * Math.cos(a)).toFixed(2)} ${(32 + R * Math.sin(a)).toFixed(2)}`;
  return (
    <svg aria-hidden viewBox="0 0 64 64" width={size} height={size} style={{ position: 'absolute', left: '50%', top: '50%', transform: 'translate(-50%, -50%)', pointerEvents: 'none', overflow: 'visible' }}>
      {Array.from({ length: n }, (_, i) => {
        const a0 = -Math.PI / 2 + i * 2 * Math.PI / n + gap / 2, a1 = -Math.PI / 2 + (i + 1) * 2 * Math.PI / n - gap / 2;
        return <path key={i} d={`M ${p(a0)} A ${R} ${R} 0 0 1 ${p(a1)}`} fill="none" strokeWidth={5} strokeLinecap="round"
          stroke={i < filled ? THEME.accent : 'rgba(255,255,255,0.2)'} style={{ transition: 'stroke 0.2s ease-out' }} />;
      })}
    </svg>
  );
}

function BombBall({ size = 26 }: { size?: number }) {
  return (
    <span style={{ position: 'relative', width: size, height: size, display: 'inline-block' }}>
      <span style={{ position: 'absolute', inset: 0, borderRadius: '50%', background: `radial-gradient(circle at 35% 30%, #5a5a5a, ${THEME.bomb} 60%, #111)` }} />
      <span style={{ position: 'absolute', right: '4%', top: '-14%', width: '34%', height: '34%', borderTop: `2.5px solid ${THEME.fuse}`, borderRight: `2.5px solid ${THEME.fuse}`, borderRadius: '0 60% 0 0' }} />
    </span>
  );
}

/** Online play (2–4 players): the room, presence and network live in App; this screen throws and shows. */
export interface SlingOnline extends OnlineLink {
  banner: string | null;      // disconnect notice (shown in the bottom bar, the board never moves)
  endMsg: string;             // the game ended without a winner (left / gone / no response / lost)
  voided?: boolean;           // this screen's own last throw was never accepted (the others spent the turn): the result shown here does not count
  onEngine: (eng: SlingEngine | null) => void;
}

// Online wording (✍️ writer + 🧪 tester gate, 2026-12-06)
const OT = {
  quitWarn: 'もう1かい おすと やめるよ',
  ended: 'おしまい',
  winMine: 'やったね！ またあそぼう',
  winTheirs: 'おしい！ つぎは かてるよ',
  toMenu: 'メニューへ',
  seatMe: 'あなた',
  seatNext: 'つぎ',
  winners: (n: number, all: boolean) => all ? 'みんなの かち！' : n === 2 ? 'ふたりの かち！' : `${n}にんの かち！`,
};

/** Online 3–4: everyone's seat in turn order, in place of the band (DESIGN.md §4). The one throwing now gets their colour,
 *  a lemon ring and a bigger gummy (it hops once when the turn reaches them); a player who left is faded with a slash. */
function SeatRow({ ui, me, names, width, height }: { ui: SlingUi; me: SPlayer; names: Record<SPlayer, string>; width: number; height: number }) {
  return (
    <div role="list" aria-label="じゅんばん" style={{ width, height, display: 'flex', gap: 6, alignItems: 'flex-end', flexShrink: 0 }}>
      {ui.players.map(p => {
        const out = ui.out.includes(p), now = !out && ui.current === p, next = !out && !now && ui.next === p, t = TONE[p];
        return (
          <div key={p} role="listitem" aria-label={`${names[p]}${p === me ? '（あなた）' : ''} ばくだん ${ui.bombs[p]}${out ? '（ぬけた）' : now ? '（いま なげる）' : next ? '（つぎ）' : ''}`} style={{
            flex: '1 1 0', minWidth: 0, height: Math.min(height, 56), borderRadius: 14, position: 'relative', boxSizing: 'border-box',
            display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-end', paddingBottom: 5, gap: 2,
            background: now ? hexA(t.base, 0.28) : 'rgba(255,255,255,0.05)',
            boxShadow: now ? `inset 0 0 0 2px ${t.base}, 0 0 0 2px ${THEME.bg}, 0 0 0 4.5px ${THEME.accent}` : next && p === me ? `inset 0 0 0 2px ${hexA(THEME.accent, 0.6)}` : 'inset 0 0 0 1.5px rgba(255,255,255,0.14)',
            opacity: out ? 0.45 : 1, filter: out ? 'saturate(0.5)' : undefined, transition: 'background 0.25s ease-out, box-shadow 0.25s ease-out',
          }}>
            <span key={now ? `now-${ui.current}` : 'idle'} className={now ? 'seat-hop' : undefined} style={{ height: 27, display: 'grid', placeItems: 'end center' }}>
              <PlayerChip player={p} size={now ? 26 : 22} />
            </span>
            <span style={{ fontFamily: FONTS.heading, fontSize: 12, lineHeight: 1.15, color: now ? THEME.text : SOFT, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '100%' }}>{names[p]}</span>
            {/* holding a bomb: a small bomb on the seat's corner (no ×N count — 2026-12-23 requirement A2) */}
            <span aria-hidden style={{ position: 'absolute', top: 3, right: 4, display: 'grid', transition: 'transform 0.25s ease-out, opacity 0.2s', opacity: !out && ui.bombs[p] > 0 ? 1 : 0, transform: !out && ui.bombs[p] > 0 ? 'none' : 'scale(0.6)' }}><BombBall size={14} /></span>
            {/* one tag per seat; when this screen is next it keeps 「あなた」 and the seat's edge lights lemon instead (the launcher says 「つぎは あなた」) */}
            {(p === me || next) && <span style={{
              position: 'absolute', top: -7, left: 4, fontSize: 10, fontWeight: 800, lineHeight: '14px', padding: '0 6px', borderRadius: 999, whiteSpace: 'nowrap',
              background: p === me ? THEME.accent : 'rgba(255,255,255,0.18)', color: p === me ? THEME.bgTop : THEME.text,
            }}>{p === me ? OT.seatMe : OT.seatNext}</span>}
            {out && <span aria-hidden style={{ position: 'absolute', inset: 8, background: 'linear-gradient(to top right, transparent 47%, rgba(255,255,255,0.6) 48%, rgba(255,255,255,0.6) 52%, transparent 53%)' }} />}
          </div>
        );
      })}
    </div>
  );
}

/** Back to the menu (replaces the old ✕ on the band): the first tap asks, the second leaves */
function HomeButton({ ask, onTap, size }: { ask: boolean; onTap: () => void; size: number }) {
  return (
    <button onClick={onTap} aria-label={ask ? 'やめる？ もういちど おすと メニューへ' : 'やめて メニューへ'} style={{
      minWidth: size, height: size, flexShrink: 0, borderRadius: 999, border: 0, cursor: 'pointer', padding: ask ? '0 12px' : 0,
      display: 'grid', placeItems: 'center', background: ask ? THEME.accent : 'rgba(255,255,255,0.10)', color: ask ? THEME.bgTop : THEME.text,
      fontFamily: FONTS.heading, fontSize: 13, whiteSpace: 'nowrap',
    }}>
      {ask ? 'やめる？' : <svg width={Math.round(size * 0.45)} height={Math.round(size * 0.45)} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M3.5 11 12 4l8.5 7" /><path d="M6 9.5V20h4.5v-5.5h3V20H18V9.5" />
      </svg>}
    </button>
  );
}

export default function SlingGame({ onMenu, cpu = false, online }: { onMenu: () => void; cpu?: boolean; online?: SlingOnline }) {
  const cvRef = useRef<HTMLCanvasElement>(null);
  const fxRef = useRef<HTMLCanvasElement>(null);
  const engRef = useRef<SlingEngine | null>(null);
  const [ui, setUi] = useState<SlingUi | null>(null);
  const [againReady, setAgainReady] = useState(false);
  const [askQuit, setAskQuit] = useState(false);   // first tap on ✕ asks, second tap leaves
  const [boardW, setBoardW] = useState(() => boardWidth());
  const [vh, setVh] = useState(() => window.innerHeight);

  // the callbacks change on every App render: the engine calls the latest ones through this ref
  const onlineRef = useRef(online);
  onlineRef.current = online;
  const isOnline = !!online;
  useEffect(() => {
    const link: OnlineLink | undefined = onlineRef.current && {
      me: onlineRef.current.me,
      players: onlineRef.current.players,
      stones: onlineRef.current.stones,
      onShot: (t, p, sh) => onlineRef.current?.onShot(t, p, sh),
      onSkip: (t, p) => onlineRef.current?.onSkip(t, p),
      onGrab: (t, p, on) => onlineRef.current?.onGrab(t, p, on),
      onDesync: () => onlineRef.current?.onDesync(),
    };
    const eng = new SlingEngine(cvRef.current!, fxRef.current!, setUi, { cpu, online: link });
    engRef.current = eng;
    onlineRef.current?.onEngine(eng);
    const dbg = window as unknown as { __sling?: SlingEngine };
    if (new URLSearchParams(location.search).has('debug')) dbg.__sling = eng;
    return () => { onlineRef.current?.onEngine(null); eng.destroy(); engRef.current = null; delete dbg.__sling; };
  }, [cpu, isOnline]);
  // online 3–4: "someone left" stays in the bottom bar for a few seconds
  const [notice, setNotice] = useState('');
  const noticeId = ui?.notice?.id ?? 0;
  useEffect(() => {
    if (!noticeId || !ui?.notice) return;
    setNotice(ui.notice.text);
    const t = setTimeout(() => setNotice(''), 3500);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noticeId]);
  const endMsg = online?.endMsg ?? '';
  useEffect(() => { if (endMsg) engRef.current?.freeze(); }, [endMsg]);

  // The board grows with the screen up to 560px (cells 24–56px, DESIGN.md §8); the band and bars scale with it
  useEffect(() => {
    const onResize = () => { setBoardW(boardWidth()); setVh(window.innerHeight); };
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    return () => { window.removeEventListener('resize', onResize); window.removeEventListener('orientationchange', onResize); };
  }, []);
  useEffect(() => { engRef.current?.setDisplayWidth(boardW); }, [boardW, cpu]);

  // the "もういっかい" button can't be hit for 1s, so a tap meant for the board doesn't restart instantly
  // A decided game (DESIGN.md §10): after the 0.2 s hold the band turns into the winner's band (0.45 s later, when the line has puffed),
  // the result card rises 0.9 s after the hold and its button works 1.6 s after it. An ending without a result has no show.
  const gameOver = !!ui?.gameOver || !!endMsg;
  const show = !!ui?.gameOver && !(online?.voided) && !online?.endMsg;
  const [bandWin, setBandWin] = useState(false);
  const [cardOn, setCardOn] = useState(false);
  // a new game: put the three back while rendering (not in an effect)
  const [wasOver, setWasOver] = useState(gameOver);
  if (wasOver !== gameOver) { setWasOver(gameOver); if (!gameOver) { setBandWin(false); setCardOn(false); setAgainReady(false); } }
  useEffect(() => {
    if (!gameOver) return;
    const fast = RM || !show;
    const ts = [
      setTimeout(() => setBandWin(true), fast ? WIN_HOLD : WIN_HOLD + 450),
      setTimeout(() => setCardOn(true), !show ? 0 : RM ? WIN_HOLD : WIN_HOLD + 900),
      setTimeout(() => setAgainReady(true), fast ? 1000 : WIN_HOLD + 1600),
    ];
    return () => ts.forEach(clearTimeout);
  }, [gameOver, show]);
  const toMenu = () => { if (askQuit) onMenu(); else { setAskQuit(true); setTimeout(() => setAskQuit(false), 3000); } };

  const names: Record<SPlayer, string> = { p1: NAME.p1, p2: cpu ? 'CPU' : NAME.p2, p3: NAME.p3, p4: NAME.p4 };
  const me = online?.me;
  const ended = !!endMsg;   // online: ended without a result
  const noResult = ended && (!ui?.gameOver || !!online?.voided);   // the end message replaces a result that did not count
  const showResult = (!!ui?.gameOver || ended) && cardOn;
  // 3–4 players get a wider jar (11/12 columns) in the same width; the band and bars keep the 10-column scale
  const W = (online ? colsFor(online.players.length) : 10) * CELL;
  const width = boardW, k = boardW / (10 * CELL), sz = (px: number, min = 0) => Math.max(min, Math.round(px * k));
  const winBand = !!ui && bandWin && !noResult && (!!ui.winner || ui.isDraw);   // the band shows the winner (or the draw)
  const markP: SPlayer | null = ui ? (ui.isDraw ? null : winBand ? ui.winners[0] ?? ui.winner : ui.current) : null;
  const tone = markP ? TONE[markP].base : '#FFFFFF';
  // the winner's name is on the band only; the result card says how it was won (not twice)
  const winText = !ui ? '' : ui.isDraw || !ui.winner ? 'ひきわけ！'
    : ui.winners.length > 1 ? OT.winners(ui.winners.length, ui.winners.length === ui.players.filter(p => !ui.out.includes(p)).length)
    : me && ui.winners[0] === me ? 'あなたの かち！' : `${names[ui.winners[0] ?? ui.winner]}の かち！`;
  const bandText = !ui ? '' : noResult ? OT.ended : winBand ? winText : me && ui.current === me ? ONLINE_TEXT.myTurn : `${names[ui.current]}の ばん`;
  const howWon = !ui ? '' : !ui.winner ? 'いっぱい！' : ui.full ? 'いっぱい！' : ui.endNote || '5つ そろった！';
  // The band and the jar never move: their top is fixed from the playing layout, and the result card just grows downward
  // (the space below is sized for the taller result card; on narrow boards its buttons wrap onto a second row)
  const bandH = Math.max(sz(54, 54), sz(40, 44) + 12), barH = sz(56, 56);
  const resultH = boardW < 330 ? Math.max(120, sz(125)) : Math.max(84, sz(84));
  const topPad = Math.max(16, Math.floor((vh - (bandH + 10 + boardW * H / W + 10 + Math.max(barH, resultH))) / 2));
  const multi = (online?.players.length ?? 2) > 2;
  // 3–4 players: the bomb button and its dots always show this screen's own bombs; the others are chips on the right
  const bp: SPlayer | null = ui ? (multi && me ? me : ui.current) : null;
  const myBombs = ui && bp ? ui.bombs[bp] : 0;
  // a full ring: the button glows (lemon pulse) for as long as the bomb is held; it does not wait for the turn
  const glow = !!ui && !ui.gameOver && !holdingBombOf(ui) && myBombs > 0;
  const btnS = sz(52, 48);
  // the bomb hops once when it fills (not with reduced motion)
  const [popKey, setPopKey] = useState(0);
  const lastBombs = useRef(0);
  useEffect(() => {
    if (myBombs > lastBombs.current && !RM) setPopKey(k => k + 1);
    lastBombs.current = myBombs;
  }, [myBombs]);
  const have = ui ? ui.bombs[ui.current] : 0;
  const holdingBomb = ui?.holding === 'bomb';
  const btnDisabled = !ui || ui.gameOver || ui.busy || ui.cpuTurn || ui.remoteTurn || ended || (!holdingBomb && have === 0);
  const hint = !ui || ui.gameOver ? ''
    : online?.banner ? online.banner
    : online && askQuit ? OT.quitWarn
    : notice ? notice
    // only what matters is written here (lost connection / someone left / quit check): whose turn it is shows in the
    // seat row and on the pad, and the bomb shows itself on its button (2026-12-23 たくやさん)
    : '';

  return (
    <div onPointerDown={unlock} onPointerUp={unlock} style={{ position: 'fixed', inset: 0, zIndex: 40, overflowY: 'auto', minHeight: '100dvh', background: `radial-gradient(120% 70% at 50% 0%, ${THEME.bgTop} 0%, ${THEME.bg} 60%)`, color: THEME.text, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-start', gap: 10, padding: `${topPad}px 16px max(16px, env(safe-area-inset-bottom))`, fontFamily: FONTS.body }}>
      {/* Top row — always the same height so the jar never moves. 3–4 online: the seat row while playing; otherwise the turn band.
          Once decided, it becomes the winner's band (their colour, mark and name in the middle; no buttons). */}
      {ui && multi && me && !winBand && !noResult
        ? <SeatRow ui={ui} me={me} names={names} width={width} height={bandH} />
        : <div style={{
            width, minHeight: bandH, height: bandH, boxSizing: 'border-box', display: 'flex', flexWrap: 'nowrap', alignItems: 'center', justifyContent: winBand ? 'center' : 'flex-start',
            gap: 8, padding: winBand ? '0 12px' : '6px 14px', borderRadius: 16, position: 'relative', flexShrink: 0,
            background: winBand && markP ? `linear-gradient(160deg, ${TONE[markP].light}, ${TONE[markP].base} 60%, ${TONE[markP].deep})`
              : ui?.isDraw || noResult ? 'rgba(255,255,255,0.10)' : `linear-gradient(90deg, ${hexA(tone, 0.35)}, ${hexA(tone, 0.08)})`,
            boxShadow: winBand && markP ? `inset 0 -3px 0 rgba(0,0,0,0.2), 0 0 0 3px ${THEME.accent}, 0 0 18px rgba(255,225,77,0.45)`
              : ui?.isDraw || noResult ? 'inset 0 0 0 2px rgba(255,255,255,0.4)' : `inset 0 0 0 2px ${hexA(tone, 0.6)}`,
            transition: 'background 0.25s ease-out, box-shadow 0.25s ease-out',
          }}>
            <span key={winBand ? 'win' : 'turn'} className={winBand ? 'win-pop' : undefined} style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              {(winBand ? ui!.winners.length ? ui!.winners : [] : markP ? [markP] : []).map(p => <PlayerChip key={p} player={p} size={winBand ? sz(28, 26) : sz(22, 22)} />)}
              <span style={{
                fontFamily: FONTS.heading, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0,
                fontSize: winBand ? `min(${sz(21, 18)}px, ${(width * 0.054).toFixed(1)}px)` : sz(15, 15),
                ...(winBand && markP ? { color: '#fff', textShadow: `0 2px 0 ${TONE[markP].deep}, 0 0 2px ${TONE[markP].deep}` } : {}),
              }}>{bandText}</span>
            </span>
            {/* one-on-one: the other side's bombs sit on the band's right (the bottom bar is full on narrow screens) */}
            {/* two players: the other one holds a bomb → 「あいて」 and a small bomb (no ×N count — 2026-12-23 requirement A2) */}
            {ui && !multi && !winBand && !gameOver && ui.bombs[ui.next] > 0 && <span aria-label="あいては ばくだんを もってる" style={{ marginLeft: 'auto', flexShrink: 0, display: 'flex', alignItems: 'center', gap: 4, fontSize: sz(13, 12), fontWeight: 800, color: SOFT, whiteSpace: 'nowrap' }}>あいて <BombBall size={16} /></span>}
          </div>}
      {/* the result, read out once (the band itself can be swapped for the seat row, so it is not the live region) */}
      <span role="status" aria-live="polite" style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap' }}>{winBand ? winText : noResult ? endMsg : ''}</span>

      <canvas ref={cvRef} style={{ display: 'block', width, height: 'auto', aspectRatio: `${W} / ${H}`, borderRadius: 14, touchAction: 'none', userSelect: 'none', WebkitUserSelect: 'none', WebkitTouchCallout: 'none' }} aria-label="びん と はっしゃだい。したの グミを ひっぱって なげる" role="img" />

      {/* Bottom bar while playing, result card once the game is decided (same place) */}
      {ui && !showResult && (
        <div style={{ width, height: barH, display: 'flex', alignItems: 'center', gap: 10 }}>
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', position: 'relative' }}>
            {/* 3–4 players: this screen's own colour stays visible on others' turns (outside the button, so it is never dimmed) */}
            {multi && me && <span style={{ position: 'absolute', top: -7, left: -7, zIndex: 1, display: 'inline-grid', pointerEvents: 'none' }}><PlayerChip player={me} size={18} /></span>}
            <button
              onClick={() => engRef.current?.toggleBomb()}
              disabled={btnDisabled}
              aria-label={holdingBomb ? 'グミに もどす' : myBombs > 0 ? 'ばくだんに もちかえる' : `ばくだんまで ${ui.charge[bp!]}/${ui.need[bp!]}`}
              className={glow ? 'bomb-ready' : undefined}
              style={{
                position: 'relative', width: btnS, height: btnS, borderRadius: '50%', flexShrink: 0, padding: 0, display: 'grid', placeItems: 'center',
                border: `2px solid ${holdingBomb ? '#fff' : THEME.glass}`,
                background: holdingBomb ? THEME.fuse : 'rgba(255,255,255,0.08)',
                cursor: btnDisabled ? 'default' : 'pointer',
              }}
            >
              {/* the ring fills one step per gummy toward the next bomb (5, then 7, then 9); full while a bomb is held */}
              <BombRing n={ui.need[bp!]} filled={myBombs > 0 ? ui.need[bp!] : ui.charge[bp!]} size={btnS + 12} />
              <span key={popKey} className={popKey ? 'bomb-pop' : undefined} style={{ display: 'grid' }}><BombBall size={sz(26, 24)} /></span>
            </button>
          </div>
          <span role={online?.banner || notice ? 'status' : undefined} style={{
            flex: 1, minWidth: 0, fontSize: (notice && hint === notice) || hint === OT.quitWarn ? sz(13, 12) : sz(14, 14), fontWeight: 800, color: SOFT, lineHeight: 1.4, lineBreak: 'strict', wordBreak: 'keep-all', overflowWrap: 'anywhere', whiteSpace: 'pre-line',
            ...(online?.banner || (notice && hint === notice) ? { padding: '4px 8px', borderRadius: 10, background: 'rgba(255,59,92,0.16)', boxShadow: 'inset 0 0 0 1.5px rgba(255,59,92,0.5)', color: THEME.text } : {}),
          }}>{hint}</span>
          <span style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
            <MuteButton size={44} />
            <HomeButton ask={askQuit} onTap={toMenu} size={44} />
          </span>
        </div>
      )}
      {ui && showResult && online && (
        <div className="result-rise" style={{ width, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, padding: '12px 14px', borderRadius: 16, background: 'rgba(255,255,255,0.08)', boxShadow: `inset 0 0 0 2px ${THEME.glass}` }}>
          <div style={{ flex: '1 1 auto', minWidth: 0 }}>
            {noResult
              ? <div style={{ fontFamily: FONTS.heading, fontSize: sz(15, 14), lineHeight: 1.45, lineBreak: 'strict', wordBreak: 'keep-all', overflowWrap: 'anywhere', whiteSpace: 'pre-line' }}>{endMsg}</div>
              : <>
                  <div style={{ fontFamily: FONTS.heading, fontSize: sz(16, 15), whiteSpace: 'nowrap' }}>{howWon}</div>
                  {ui.winner && <div style={{ fontSize: sz(14, 13), color: SOFT, fontWeight: 800, marginTop: 2, whiteSpace: 'nowrap' }}>{ui.full ? ui.endNote : me && ui.winners.includes(me) ? OT.winMine : OT.winTheirs}</div>}
                </>}
          </div>
          <span style={{ display: 'flex', gap: 6, marginLeft: 'auto', alignItems: 'center' }}><MuteButton size={44} />
          <button id="menuBtn" disabled={!againReady} onClick={onMenu} style={{
            fontFamily: FONTS.heading, fontSize: sz(14, 14), border: 0, borderRadius: 14, minHeight: 44, padding: '0 16px', background: THEME.accent, color: THEME.bgTop,
            boxShadow: 'inset 0 -3px 0 rgba(0,0,0,0.18)', opacity: againReady ? 1 : 0.4, cursor: againReady ? 'pointer' : 'default',
          }}>{OT.toMenu}</button></span>
        </div>
      )}
      {ui?.gameOver && !online && cardOn && (
        <div className="result-rise" style={{ width, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, padding: '12px 14px', borderRadius: 16, background: 'rgba(255,255,255,0.08)', boxShadow: `inset 0 0 0 2px ${THEME.glass}` }}>
          <div style={{ flex: '1 1 auto', minWidth: 'max-content' }}>
            <div style={{ fontFamily: FONTS.heading, fontSize: sz(16, 15), whiteSpace: 'nowrap' }}>{howWon}</div>
            <div style={{ fontSize: sz(14, 13), color: SOFT, fontWeight: 800, marginTop: 2, whiteSpace: 'nowrap' }}>
              ソーダ <b style={{ fontFamily: FONTS.logo, fontWeight: 400, color: THEME.text, fontSize: sz(16, 15) }}>{ui.wins.p1}</b> − <b style={{ fontFamily: FONTS.logo, fontWeight: 400, color: THEME.text, fontSize: sz(16, 15) }}>{ui.wins.p2}</b> {names.p2}
            </div>
          </div>
          <div style={{ display: 'flex', gap: 6, marginLeft: 'auto', alignItems: 'center' }}>
            <MuteButton size={44} />
            <button id="againBtn" disabled={!againReady} onClick={() => { setAgainReady(false); engRef.current?.clearConfetti(); engRef.current?.newGame(); }} style={{
              fontFamily: FONTS.heading, fontSize: sz(14, 14), border: 0, borderRadius: 14, minHeight: 44, padding: '0 14px', background: THEME.accent, color: THEME.bgTop,
              boxShadow: 'inset 0 -3px 0 rgba(0,0,0,0.18)', opacity: againReady ? 1 : 0.4, cursor: againReady ? 'pointer' : 'default',
            }}>もういっかい</button>
            <button onClick={onMenu} style={{ fontFamily: FONTS.heading, fontSize: sz(12, 12), border: 0, borderRadius: 12, minHeight: 44, padding: '0 12px', background: 'transparent', color: THEME.muted, boxShadow: `inset 0 0 0 2px ${THEME.glass}`, cursor: 'pointer' }}>メニュー</button>
          </div>
        </div>
      )}

      {/* Overlay so the held gummy/bomb and the rubber band draw on top of everything and never get clipped */}
      <canvas ref={fxRef} style={{ position: 'fixed', inset: 0, width: '100%', height: '100%', pointerEvents: 'none', zIndex: 50 }} />
    </div>
  );
}
