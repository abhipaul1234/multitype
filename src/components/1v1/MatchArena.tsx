'use client';

import React, { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { serverTimeToLocalMs } from '@/lib/serverClock';
import MtTypingArea from '@/components/typing/practice/MtTypingArea';
import { useMatchTyping, type LiveSnapshot } from '@/components/typing/practice/useMatchTyping';
import type { MatchResultPayload } from '@/components/typing/practice/mtMatch';
import LiveStatsBoard from '@/components/typing/LiveStatsBoard';
import OpponentStatsBoard, { OpponentStatsBoardRef } from './OpponentStatsBoard';
import Avatar from '@/components/Avatar';
import { getMatchText } from '@/components/typing/textSources';
import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';

interface MatchArenaProps {
  supabase: SupabaseClient;
  channel: RealtimeChannel;
  matchId: string;
  passageKey?: string | null;
  /** 'easy' = words generated from textSeed; anything else = the stored paragraph. */
  difficulty?: string | null;
  textSeed?: number | null;
  /** Round length in seconds (30 / 60 / 90 / 120); 60 when unknown. */
  durationSeconds?: number | null;
  startedAt: string;
  myId: string;
  opponentInfo?: {
    id: string;
    name: string;
    isGuest: boolean;
    avatarStyle?: string | null;
    avatarSeed?: string | null;
  };
  isOpponentOnline: boolean;
  /** The local player's identity, shown in the "Your Stats" header. */
  me?: { name: string; avatarStyle?: string | null; avatarSeed?: string | null };
  onMatchCompleted?: () => void;
}

const DEFAULT_MATCH_DURATION = 60; // seconds

export default function MatchArena({
  supabase,
  channel,
  matchId,
  passageKey,
  difficulty,
  textSeed,
  durationSeconds,
  startedAt,
  myId,
  opponentInfo,
  isOpponentOnline,
  me,
  onMatchCompleted
}: MatchArenaProps) {
  const MATCH_DURATION = durationSeconds && durationSeconds > 0 ? durationSeconds : DEFAULT_MATCH_DURATION;
  const [passage, setPassage] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [submitStatus, setSubmitStatus] = useState<string | null>(null);

  const opponentRef = useRef<OpponentStatsBoardRef>(null);

  // Guard to prevent multiple submissions
  const hasSubmittedRef = useRef(false);
  const retryCountRef = useRef(0);


  // 2. Result Submission logic
  // The result comes from the Practice scoring (headline numbers + the tallies they were computed from);
  // the server re-computes WPM and accuracy from the tallies and refuses a result that does not follow from them.
  const submitFinalResult = useCallback(async (snap: MatchResultPayload) => {
    if (hasSubmittedRef.current) return;
    hasSubmittedRef.current = true;

    try {
      // Send one final broadcast
      channel.send({
        type: 'broadcast',
        event: 'gameplay_snapshot',
        payload: {
          player_id: myId,
          wpm: Math.round(snap.wpm),
          accuracy: Math.floor(snap.accuracy),
          progress: snap.progress,
        }
      });

      setSubmitStatus('Submitting results...');
      
      // Submit to database
      const { data, error } = await supabase.rpc('submit_match_results', {
        p_match_id: matchId,
        p_final_wpm: snap.wpm,
        p_final_accuracy: snap.accuracy,
        p_final_progress: snap.progress,
        p_stats: snap.stats,
      });

      if (error) {
        console.error('Failed to submit results:', error);
        setSubmitStatus(`Error: ${error.message}. Retrying...`);
        if (retryCountRef.current < 100) {
          retryCountRef.current++;
          hasSubmittedRef.current = false; // unlock
          setTimeout(() => submitFinalResult(snap), 1500);
        } else {
          setSubmitStatus('Failed to submit results permanently.');
        }
        return; // stop execution for this attempt
      }
      
      setSubmitStatus('Waiting for opponent to finish...');
      
      // Note: If data.status === 'completed', the parent page.tsx will automatically transition
      if (data?.status === 'completed') {
         setSubmitStatus('Match completed! Transitioning...');
         channel.send({
           type: 'broadcast',
           event: 'match_status_changed',
           payload: { status: 'completed' }
         });
         
         // Update our own local state since Realtime doesn't echo broadcasts back to the sender
         onMatchCompleted?.();
      }
    } catch (err: any) {
      console.error(err);
      setSubmitStatus(`Exception: ${err.message}. Retrying...`);
      if (retryCountRef.current < 100) {
        retryCountRef.current++;
        hasSubmittedRef.current = false;
        setTimeout(() => submitFinalResult(snap), 1500);
      }
    }
  }, [channel, myId, matchId, supabase, onMatchCompleted]);

  // 3. Practice typing engine, started at the synchronised match start (server start time on this browser's clock)
  const startMs = useMemo(() => serverTimeToLocalMs(startedAt), [startedAt]);
  const broadcastSnapshot = useCallback((s: LiveSnapshot) => {
    // Throttled by the hook (every 250 ms), never per keystroke
    channel.send({
      type: 'broadcast',
      event: 'gameplay_snapshot',
      payload: { player_id: myId, wpm: s.wpm, accuracy: s.accuracy, progress: s.progress },
    });
  }, [channel, myId]);
  const { areaRef, phase, remaining: remainingSeconds, store, handlers } = useMatchTyping({
    passage,
    startMs,
    durationSeconds: MATCH_DURATION,
    onResult: submitFinalResult,
    onSnapshot: broadcastSnapshot,
  });

  // 1. Load the match text from its persisted identity (paragraph key, or word-list seed)
  useEffect(() => {
    let active = true;
    getMatchText({ difficulty, passageKey, textSeed, durationSeconds })
      .then((text) => {
        if (!active) return;
        setPassage(text);
        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        console.error(err);
        setError('Failed to load match text.');
        setLoading(false);
      });
      
    return () => {
      active = false;
    };
  }, [passageKey, difficulty, textSeed, durationSeconds]);

  // 4. Opponent Broadcast Listener
  // The opponent id is read through a ref so this listener is registered ONCE per channel.
  // (Previously it depended on the `opponentInfo` object, which the parent recreates on every
  // render, so a new un-removable handler was added to the channel each time.)
  const opponentIdRef = useRef<string | undefined>(opponentInfo?.id);
  useEffect(() => {
    opponentIdRef.current = opponentInfo?.id;
  }, [opponentInfo?.id]);

  useEffect(() => {
    channel.on('broadcast', { event: 'gameplay_snapshot' }, (payload) => {
      const data = payload.payload;
      if (opponentIdRef.current && data.player_id === opponentIdRef.current) {
        opponentRef.current?.updateStats(data.wpm, data.accuracy, data.progress);
      }
    });
    // channel subscription is managed by parent
  }, [channel]);

  if (loading) {
    return <div className="text-white/50 text-sm font-bold uppercase tracking-widest animate-pulse">Loading Arena...</div>;
  }

  if (error) {
    return <div className="text-red-400 font-bold">{error}</div>;
  }

  return (
    <div className="w-full max-w-6xl flex flex-col gap-6">
      
      {/* Opponent HUD (Top) */}
      {/* Hidden (kept mounted so broadcasts keep updating it) while the player is typing */}
      <div className={`w-full max-w-2xl mx-auto ${phase === 'running' ? 'hidden' : ''}`}>
        {opponentInfo ? (
          <OpponentStatsBoard 
            ref={opponentRef}
            opponentName={opponentInfo.name}
            isGuest={opponentInfo.isGuest}
            avatarStyle={opponentInfo.avatarStyle}
            avatarSeed={opponentInfo.avatarSeed}
            isOnline={isOpponentOnline}
          />
        ) : (
          <div className="flex items-center justify-center h-[120px] rounded-2xl border border-white/5 bg-black/40 border-dashed text-white/30 text-xs font-bold tracking-widest uppercase">
            No Opponent
          </div>
        )}
      </div>

      {/* Local Player Area (Bottom) */}
      <div className="flex flex-col gap-4">
        
        {/* Local Player HUD */}
        <div className="flex flex-col gap-3 rounded-xl p-5 relative overflow-hidden" style={{ background: '#2c2e31' }}>
           {/* Finishing overlay */}
           {phase === 'finished' && (
             <div className="absolute inset-0 bg-black/60 backdrop-blur-sm z-10 flex flex-col items-center justify-center gap-2">
               <span className="text-2xl font-black text-white tracking-widest uppercase shadow-black drop-shadow-md">FINISHED</span>
               {submitStatus && (
                 <span className="text-xs font-bold text-yellow-300 tracking-widest uppercase animate-pulse">{submitStatus}</span>
               )}
             </div>
           )}
           <div className="flex items-center justify-between opacity-80">
              <span className="flex items-center gap-2 text-xs font-bold uppercase tracking-widest text-white/50">
                {me && <Avatar style={me.avatarStyle} seed={me.avatarSeed} name={me.name} size={28} />}
                Your Stats
              </span>
           </div>
           <LiveStatsBoard 
             store={store} 
             remainingSeconds={remainingSeconds} 
             mode="timed" 
             phase={phase} 
           />
        </div>

        {/* Typing Passage Area */}
        <div className="outline-none cursor-text relative px-2 py-6">
          <MtTypingArea
            ref={areaRef}
            onStart={handlers.onStart}
            onTick={handlers.onTick}
            onFinish={handlers.onFinish}
          />
        </div>

      </div>

    </div>
  );
}
