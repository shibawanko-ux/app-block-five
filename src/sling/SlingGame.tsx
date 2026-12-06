// "Pull everything" play screen for two people on one device (DESIGN.md §4–5).
import { useEffect, useRef, useState } from 'react';
import { COLORS as THEME, FONTS } from '../theme';
import { CELL, H, ONLINE_TEXT, SlingEngine, type OnlineLink, type SlingUi } from './engine';
import { HEART_SVG, MARK_INK, TRI_PTS, starPath } from './draw';
import MuteButton from './MuteButton';
import { unlock } from './sound';
import { BOMB_EVERY, NAME, colsFor, type SPlayer } from './rules';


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
      {player === 'p1'
        ? <span style={{ width: size * 0.4, height: size * 0.4, borderRadius: '50%', border: `${Math.max(2, size * 0.09)}px solid ${MARK_INK.p1}` }} />
        : <svg width={size * 0.6} height={size * 0.6} viewBox="-1 -1 2 2" aria-hidden>
            <path d={player === 'p2' ? starPath(0.95, 0.42) : player === 'p3' ? 'M' + TRI_PTS.map(([x, y]) => `${x * 0.9} ${y * 0.9}`).join('L') + 'Z' : HEART_SVG}
              fill="none" stroke={MARK_INK[player]} strokeWidth={0.24} strokeLinejoin="round" />
          </svg>}
    </span>
  );
}

// Board width in CSS px: as wide as the screen allows, up to 560. The space left for the band and the bottom
// bar/result card grows with the board (≈60 + 200·k px), which gives the 0.49 factor on the height.
function boardWidth() {
  const vw = window.innerWidth, vh = window.innerHeight;
  return Math.max(200, Math.floor(Math.min(560, vw - 32, (vh - 60) * 0.49)));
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
  theirTurn: (n: string) => `${n}の ばん だよ`,
  theirGrab: (n: string) => `${n}が ねらってる！`,
  quitWarn: 'もう1かい おすと やめるよ',
  ended: 'おしまい',
  winMine: 'やったね！ またあそぼう',
  winTheirs: 'おしい！ つぎは かてるよ',
  toMenu: 'メニューへ',
  bombHintMulti: 'ばくだんを ひいて\nきんいろで はなす',
  winners: (n: number, all: boolean) => all ? 'みんなの かち！' : n === 2 ? 'ふたりの かち！' : `${n}にんの かち！`,
};

/** Online 3–4: one opponent in the bottom bar — chip, bombs left, a ring on whoever throws now, faded with a slash once they left */
function OppChip({ player, bombs, now, out, size }: { player: SPlayer; bombs: number; now: boolean; out: boolean; size: number }) {
  return (
    <span aria-label={`${NAME[player]} ばくだん ${bombs}${out ? '（ぬけた）' : now ? '（いま なげる）' : ''}`} style={{ position: 'relative', display: 'inline-grid', placeItems: 'center', flexShrink: 0 }}>
      {now && !out && <span style={{ position: 'absolute', inset: -4, borderRadius: '38%', boxShadow: `0 0 0 2.5px ${THEME.accent}` }} />}
      <span style={{ display: 'inline-grid', opacity: out ? 0.45 : 1, filter: out ? 'saturate(0.5)' : undefined }}><PlayerChip player={player} size={size} /></span>
      {out
        ? <span style={{ position: 'absolute', width: 2.5, height: size * 1.25, background: SOFT, borderRadius: 2, transform: 'rotate(40deg)' }} />
        : <span style={{ position: 'absolute', bottom: -7, right: -9, padding: '1px 5px', borderRadius: 999, background: bombs > 0 ? '#D9244A' : '#5A4A6E', color: '#fff', fontSize: 10, fontWeight: 900, lineHeight: 1.3 }}>×{bombs}</span>}
    </span>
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
  const gameOver = !!ui?.gameOver || !!endMsg;   // online: an ending without a result also waits 1s before its button works
  useEffect(() => {
    if (!gameOver) return;
    const t = setTimeout(() => setAgainReady(true), 1000);
    return () => clearTimeout(t);
  }, [gameOver]);

  const names: Record<SPlayer, string> = { p1: NAME.p1, p2: cpu ? 'CPU' : NAME.p2, p3: NAME.p3, p4: NAME.p4 };
  const me = online?.me;
  const ended = !!endMsg;   // online: ended without a result
  const noResult = ended && (!ui?.gameOver || !!online?.voided);   // the end message replaces a result that did not count
  const showResult = !!ui?.gameOver || ended;
  // 3–4 players get a wider jar (11/12 columns) in the same width; the band and bars keep the 10-column scale
  const W = (online ? colsFor(online.players.length) : 10) * CELL;
  const width = boardW, k = boardW / (10 * CELL), sz = (px: number, min = 0) => Math.max(min, Math.round(px * k));
  const markP: SPlayer | null = ui ? (ui.isDraw ? null : ui.winner || ui.current) : null;
  const tone = markP ? TONE[markP].base : '#FFFFFF';
  // after a win the band says what happened; the winner's name is only on the result card (not twice)
  const bandText = !ui ? '' : noResult ? OT.ended : ui.isDraw ? 'ひきわけ！' : ui.winner ? (ui.full ? 'いっぱい！' : ui.endNote || '5つ そろった！')
    : me && ui.current === me ? ONLINE_TEXT.myTurn : `${names[ui.current]}の ばん`;
  // The band and the jar never move: their top is fixed from the playing layout, and the result card just grows downward
  // (the space below is sized for the taller result card; on narrow boards its buttons wrap onto a second row)
  const bandH = Math.max(sz(54, 54), sz(40, 44) + 12), barH = sz(56, 56);
  const resultH = boardW < 330 ? Math.max(120, sz(125)) : Math.max(84, sz(84));
  const topPad = Math.max(16, Math.floor((vh - (bandH + 10 + boardW * H / W + 10 + Math.max(barH, resultH))) / 2));
  const multi = (online?.players.length ?? 2) > 2;
  // 3–4 players: the bomb button and its dots always show this screen's own bombs; the others are chips on the right
  const bp: SPlayer | null = ui ? (multi && me ? me : ui.current) : null;
  const myBombs = ui && bp ? ui.bombs[bp] : 0;
  const opps: SPlayer[] = multi && me && online ? (() => { const ps = online.players, i = ps.indexOf(me); return [...ps.slice(i + 1), ...ps.slice(0, i)]; })() : [];
  const have = ui ? ui.bombs[ui.current] : 0;
  const holdingBomb = ui?.holding === 'bomb';
  const btnDisabled = !ui || ui.gameOver || ui.busy || ui.cpuTurn || ui.remoteTurn || ended || (!holdingBomb && have === 0);
  const ready = !!ui && !ui.gameOver && !ui.cpuTurn && !ui.remoteTurn && !holdingBomb && have > 0;
  const hint = !ui || ui.gameOver ? ''
    : online?.banner ? online.banner
    : online && askQuit ? OT.quitWarn
    : notice ? notice
    : ui.cpuTurn ? 'CPUが かんがえ中…'
    : ui.remoteTurn ? (ui.remoteGrab ? OT.theirGrab(names[ui.current]) : OT.theirTurn(names[ui.current]))
    : ui.busy ? ''
    : holdingBomb ? (multi ? OT.bombHintMulti : 'よこで ねらう・すこし ひくほど うえ。きんいろで はなすと つよい')
    : ui.bombUsed[ui.current] ? 'ばくだんは もう つかったよ（1しあい 1かい）'
    : have === 0 ? `ばくだんまで あと${BOMB_EVERY - ui.charge[ui.current]}かい` : 'ばくだんボタンを おすと つかえるよ！';

  return (
    <div onPointerDown={unlock} onPointerUp={unlock} style={{ position: 'fixed', inset: 0, zIndex: 40, overflowY: 'auto', minHeight: '100dvh', background: `radial-gradient(120% 70% at 50% 0%, ${THEME.bgTop} 0%, ${THEME.bg} 60%)`, color: THEME.text, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-start', gap: 10, padding: `${topPad}px 16px max(16px, env(safe-area-inset-bottom))`, fontFamily: FONTS.body }}>
      {/* Turn band — always the same height; the 34px slot on the right stays empty when playing on one device */}
      <div style={{
        width, minHeight: bandH, boxSizing: 'border-box', display: 'flex', flexWrap: 'nowrap', alignItems: 'center', gap: 6, padding: '6px 10px 6px 14px', borderRadius: 16,
        background: ui?.isDraw ? 'rgba(255,255,255,0.08)' : `linear-gradient(90deg, ${hexA(tone, 0.35)}, ${hexA(tone, 0.08)})`,
        boxShadow: ui?.isDraw ? 'inset 0 0 0 2px rgba(255,255,255,0.3)' : `inset 0 0 0 2px ${hexA(tone, 0.6)}`,
        transition: 'background 0.25s ease-out, box-shadow 0.25s ease-out', position: 'relative',
      }}>
        {multi && !!ui?.myTurnId && <span key={ui.myTurnId} className="band-flash" aria-hidden style={{ position: 'absolute', inset: 0, borderRadius: 16, pointerEvents: 'none', background: hexA(tone, 0.35), boxShadow: `inset 0 0 0 2px ${tone}` }} />}
        {markP && <PlayerChip player={markP} size={sz(22, 22)} />}
        <span style={{ fontFamily: FONTS.heading, fontSize: sz(15, 15), whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0, flex: '0 1 auto' }}>{bandText}</span>
        <span style={{ marginLeft: 'auto', display: 'flex' }}><MuteButton size={sz(40, 44)} /></span>
        <button
          onClick={() => { if (askQuit) onMenu(); else { setAskQuit(true); setTimeout(() => setAskQuit(false), 3000); } }}
          aria-label="やめて メニューへ"
          style={{
            minWidth: sz(40, 44), height: sz(40, 44), flexShrink: 0, borderRadius: 999, border: 0, cursor: 'pointer', padding: askQuit ? '0 12px' : 0,
            background: askQuit ? THEME.accent : 'rgba(255,255,255,0.10)', color: askQuit ? THEME.bgTop : THEME.muted,
            fontFamily: FONTS.heading, fontSize: askQuit ? sz(13, 13) : sz(16, 16),
          }}
        >{askQuit ? 'やめる？' : '✕'}</button>
      </div>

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
              aria-label={holdingBomb ? 'グミに もどす' : 'ばくだんに もちかえる'}
              className={ready ? 'bomb-ready' : undefined}
              style={{
                position: 'relative', width: sz(52, 48), height: sz(52, 48), borderRadius: 16, flexShrink: 0, padding: 0, display: 'grid', placeItems: 'center',
                border: `2px solid ${holdingBomb ? THEME.fuse : THEME.glass}`,
                background: holdingBomb ? 'rgba(255,59,92,0.18)' : 'rgba(255,255,255,0.06)',
                boxShadow: holdingBomb ? '0 0 14px rgba(255,59,92,0.6)' : 'none',
                opacity: btnDisabled && !holdingBomb ? 0.35 : 1, cursor: btnDisabled ? 'not-allowed' : 'pointer',
              }}
            >
              <BombBall size={sz(26, 24)} />
              <span style={{ position: 'absolute', bottom: -6, right: -6, padding: '2px 6px', borderRadius: 999, background: myBombs > 0 ? '#D9244A' : '#5A4A6E', color: '#fff', fontSize: sz(11, 11), fontWeight: 900 }}>×{myBombs}</span>
            </button>
            <div style={{ display: 'flex', gap: 4, marginTop: 4 }} aria-label={`ばくだんまで ${ui.charge[bp!]}/${BOMB_EVERY}`}>
              {Array.from({ length: BOMB_EVERY }, (_, i) => (
                <i key={i} style={{ width: sz(6, 6), height: sz(6, 6), borderRadius: '50%', background: ui.bombUsed[bp!] ? 'rgba(255,255,255,0.08)' : i < ui.charge[bp!] ? THEME.accent : 'rgba(255,255,255,0.2)' }} />
              ))}
            </div>
          </div>
          <span role={online?.banner || notice ? 'status' : undefined} style={{
            flex: 1, minWidth: 0, fontSize: notice && hint === notice ? sz(13, 12) : sz(14, 14), fontWeight: 800, color: SOFT, lineHeight: 1.4, lineBreak: 'strict', wordBreak: 'keep-all', overflowWrap: 'anywhere', whiteSpace: 'pre-line',
            ...(online?.banner || (notice && hint === notice) ? { padding: '4px 8px', borderRadius: 10, background: 'rgba(255,59,92,0.16)', boxShadow: 'inset 0 0 0 1.5px rgba(255,59,92,0.5)', color: THEME.text } : {}),
          }}>{hint}</span>
          {multi && <span style={{ display: 'flex', gap: 7, alignItems: 'center', paddingRight: 9, paddingBottom: 4 }}>
            {opps.map(p => <OppChip key={p} player={p} bombs={ui.bombs[p]} now={ui.current === p} out={ui.out.includes(p)} size={26} />)}
          </span>}
          {!multi && <span style={{ fontSize: sz(13, 13), fontWeight: 800, color: SOFT, whiteSpace: 'nowrap' }}>あいて ×{ui.bombs[ui.next]}</span>}
        </div>
      )}
      {ui && showResult && online && (
        <div className="result-rise" style={{ width, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, padding: '12px 14px', borderRadius: 16, background: 'rgba(255,255,255,0.08)', boxShadow: `inset 0 0 0 2px ${THEME.glass}` }}>
          {!ended && ui.winners.map(w => <PlayerChip key={w} player={w} size={sz(28, 26)} />)}
          <div style={{ flex: '1 1 auto', minWidth: 0 }}>
            {noResult
              ? <div style={{ fontFamily: FONTS.heading, fontSize: sz(15, 14), lineHeight: 1.45, lineBreak: 'strict', wordBreak: 'keep-all', overflowWrap: 'anywhere', whiteSpace: 'pre-line' }}>{endMsg}</div>
              : <>
                  <div style={{ fontFamily: FONTS.heading, fontSize: sz(16, 15), whiteSpace: 'nowrap' }}>{!ui.winner ? 'ひきわけ！'
                    : ui.winners.length > 1 ? OT.winners(ui.winners.length, ui.winners.length === ui.players.filter(p => !ui.out.includes(p)).length)
                    : me && ui.winners[0] === me ? 'あなたの かち！' : `${names[ui.winners[0]]}の かち！`}</div>
                  {ui.winner && <div style={{ fontSize: sz(14, 13), color: SOFT, fontWeight: 800, marginTop: 2, whiteSpace: 'nowrap' }}>{ui.full ? ui.endNote : me && ui.winners.includes(me) ? OT.winMine : OT.winTheirs}</div>}
                </>}
          </div>
          <button id="menuBtn" disabled={!againReady} onClick={onMenu} style={{
            marginLeft: 'auto', fontFamily: FONTS.heading, fontSize: sz(14, 14), border: 0, borderRadius: 14, minHeight: 44, padding: '0 16px', background: THEME.accent, color: THEME.bgTop,
            boxShadow: 'inset 0 -3px 0 rgba(0,0,0,0.18)', opacity: againReady ? 1 : 0.4, cursor: againReady ? 'pointer' : 'default',
          }}>{OT.toMenu}</button>
        </div>
      )}
      {ui?.gameOver && !online && (
        <div className="result-rise" style={{ width, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, padding: '12px 14px', borderRadius: 16, background: 'rgba(255,255,255,0.08)', boxShadow: `inset 0 0 0 2px ${THEME.glass}` }}>
          {ui.winner && <PlayerChip player={ui.winner} size={sz(28, 26)} />}
          <div style={{ flex: '1 1 auto', minWidth: 'max-content' }}>
            <div style={{ fontFamily: FONTS.heading, fontSize: sz(16, 15), whiteSpace: 'nowrap' }}>{ui.winner ? `${names[ui.winner]}の かち！` : 'ひきわけ！'}</div>
            <div style={{ fontSize: sz(14, 13), color: SOFT, fontWeight: 800, marginTop: 2, whiteSpace: 'nowrap' }}>
              ソーダ <b style={{ fontFamily: FONTS.logo, fontWeight: 400, color: THEME.text, fontSize: sz(16, 15) }}>{ui.wins.p1}</b> − <b style={{ fontFamily: FONTS.logo, fontWeight: 400, color: THEME.text, fontSize: sz(16, 15) }}>{ui.wins.p2}</b> {names.p2}
            </div>
          </div>
          <div style={{ display: 'flex', gap: 6, marginLeft: 'auto' }}>
            <button id="againBtn" disabled={!againReady} onClick={() => { setAgainReady(false); engRef.current?.newGame(); }} style={{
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
