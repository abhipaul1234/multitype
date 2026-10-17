'use client';

import { MdExitToApp, MdRestartAlt } from 'react-icons/md';
import Avatar from '@/components/Avatar';
import { TEAM_NAME, type TeamId, type TeamPlayer, type TeamState } from './teamTypes';

interface Props {
  state: TeamState;
  busy: boolean;
  onRematch: () => void;
  onExit: () => void;
}

const fmt = (n: number | null | undefined) => (n === null || n === undefined ? '—' : Number(n).toFixed(2));

/** Restrained results for team modes (no celebration animation). */
export default function TeamResults({ state, busy, onRematch, onExit }: Props) {
  const { match, players } = state;
  const me = players.find((p) => p.is_me);
  const winner = match.winner_team;
  const teams: TeamId[] = ['A', 'B'];

  const title =
    winner === 'draw' ? 'Draw'
    : winner && me ? (winner === me.team ? 'Your team won' : 'Your team lost')
    : 'Match finished';

  const scoreOf = (t: TeamId) => (t === 'A' ? match.team_a_score : match.team_b_score);
  const rematchLabel = match.rematch_match_id ? 'Join rematch' : 'Play again';
  const reasonText =
    match.end_reason === 'forfeit' ? 'The match ended by forfeit.'
    : match.end_reason === 'timeout' ? 'Missing results were scored as 0.'
    : null;

  return (
    <div className="flex w-full max-w-4xl flex-col items-center gap-8">
      <div className="text-center">
        <h1 className="text-4xl font-black text-white">{title}</h1>
        {winner && winner !== 'draw' && (
          <p className="mt-1 text-sm font-bold text-yellow-300/90">
            {TEAM_NAME[winner]} wins — {players.filter((p) => p.team === winner).map((p) => p.display_name).join(' & ')}
          </p>
        )}
        {winner === 'draw' && <p className="mt-1 text-sm font-bold text-white/60">Both teams finished with the same score.</p>}
        {reasonText && <p className="mt-1 text-xs text-white/45">{reasonText}</p>}
      </div>

      <div className="grid w-full grid-cols-1 gap-5 md:grid-cols-2">
        {teams.map((t) => {
          const members = players.filter((p) => p.team === t);
          const isWinner = winner === t;
          return (
            <section key={t} className="rounded-2xl border bg-black/50 p-5"
              style={{ borderColor: isWinner ? 'rgba(226,183,20,0.55)' : 'rgba(255,255,255,0.1)' }}>
              <div className="mb-4 flex items-baseline justify-between">
                <h2 className="text-sm font-black uppercase tracking-widest text-white">
                  {TEAM_NAME[t]}{isWinner ? ' · Winner' : ''}
                </h2>
                <div className="text-right">
                  <div className="text-[10px] uppercase tracking-widest text-white/40">Team score</div>
                  <div className="text-3xl font-black tabular-nums text-white">{fmt(scoreOf(t))}</div>
                </div>
              </div>
              <div className="flex flex-col gap-3">
                {members.map((p) => <MemberRow key={p.id} p={p} />)}
              </div>
              <p className="mt-3 text-[10px] text-white/35">
                Team score = average of {members.length === 1 ? 'the solo player' : 'both players'}&apos; individual scores.
              </p>
            </section>
          );
        })}
      </div>

      <p className="max-w-xl text-center text-xs text-white/40">
        Individual score = WPM × (Accuracy ÷ 100). Progress is shown for reference and does not affect the result.
        WPM and accuracy use the same formulas as Monkeytype (monkeytype.com), credited to its authors; the score above is this site&apos;s own.
      </p>

      <div className="flex gap-3">
        <button type="button" disabled={busy} onClick={onRematch}
          className="flex items-center gap-2 rounded-xl px-7 py-3 text-sm font-black disabled:opacity-50"
          style={{ background: '#e2b714', color: '#323437' }}>
          <MdRestartAlt size={18} /> {rematchLabel}
        </button>
        <button type="button" onClick={onExit}
          className="flex items-center gap-2 rounded-xl border border-white/15 bg-white/10 px-7 py-3 text-sm font-bold text-white hover:bg-white/20">
          <MdExitToApp size={18} /> Exit
        </button>
      </div>
    </div>
  );
}

function MemberRow({ p }: { p: TeamPlayer }) {
  const done = p.final_wpm !== null && p.final_accuracy !== null;
  return (
    <div className="rounded-xl bg-black/40 p-3">
      <div className="flex items-center justify-between">
        <p className="flex min-w-0 items-center gap-2 truncate text-sm font-bold text-white">
          <Avatar style={p.avatar_style} seed={p.avatar_seed} name={p.display_name} size={28} />
          {p.display_name}
          {p.is_me && <span className="ml-2 rounded-full bg-white/10 px-2 py-0.5 text-[10px] uppercase text-white/60">You</span>}
          {p.forfeited && <span className="ml-2 text-[10px] font-bold uppercase text-red-400">Forfeited</span>}
        </p>
        <p className="font-mono text-[11px] text-white/40">{p.is_guest ? 'Guest' : `#${p.player_code ?? '----'}`}</p>
      </div>
      {done ? (
        <div className="mt-2 grid grid-cols-4 gap-2 text-center">
          <Stat label="WPM" value={String(p.final_wpm)} />
          <Stat label="ACC" value={`${p.final_accuracy}%`} />
          <Stat label="PROG" value={`${p.final_progress ?? 0}%`} />
          <Stat label="SCORE" value={fmt(p.final_score)} strong />
        </div>
      ) : (
        <p className="mt-2 text-[11px] font-bold uppercase tracking-widest text-white/30">No result recorded (scored 0)</p>
      )}
    </div>
  );
}

function Stat({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div>
      <div className="text-[9px] uppercase tracking-widest text-white/40">{label}</div>
      <div className={`tabular-nums ${strong ? 'text-lg font-black text-yellow-300' : 'text-base font-bold text-white'}`}>{value}</div>
    </div>
  );
}
