// Visual tokens for the "puni-puni gummy" theme. Values mirror DESIGN.md §2–3.

export const COLORS = {
  bg: '#2B1B3D',
  bgTop: '#3A2652',
  jar: '#3D2A55',
  jarLine: 'rgba(255,255,255,0.07)',
  glass: 'rgba(255,255,255,0.20)',
  p1: { base: '#36C2F0', light: '#6FD8FA', deep: '#1B8FBF' },
  p2: { base: '#FF7A59', light: '#FFA184', deep: '#D9532F' },
  // p3 melon / p4 grape-ish red-violet (DESIGN.md §2)
  p3: { base: '#66D98A', light: '#9BEBB2', deep: '#2E9E5B' },
  p4: { base: '#D27BFF', light: '#E2A7FF', deep: '#A35BCF' },   // red-violet (2026-12-23 requirement A1: the pink sat too close to the orange)
  bomb: '#2A2A2A',
  fuse: '#FF3B5C',
  accent: '#FFE14D',
  sub: '#EAD9FF',
  text: '#FFF6EC',
  muted: '#BFAED6',
  soft: 'rgba(255,246,236,0.85)',   // small helper text that must stay readable (bottom bar, result score)
} as const;

export const FONTS = {
  logo: '"Bagel Fat One", "Mochiy Pop One", system-ui, sans-serif',
  heading: '"Mochiy Pop One", system-ui, sans-serif',
  body: '"M PLUS Rounded 1c", system-ui, sans-serif',
} as const;
