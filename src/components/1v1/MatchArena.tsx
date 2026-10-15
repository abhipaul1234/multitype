'use client';

import React, { useEffect, useRef, useState, useCallback } from 'react';
import { useTypingEngine } from '@/components/typing/useTypingEngine';
import { serverTimeToLocalMs } from '@/lib/serverClock';
import TypingTextRenderer from '@/components/typing/TypingTextRenderer';
import LiveStatsBoard from '@/components/typing/LiveStatsBoard';
import OpponentStatsBoard, { OpponentStatsBoardRef } from './OpponentStatsBoard';
import Avatar from '@/components/Avatar';
import { type TypingSnapshot } from '@/components/typing/typingUtils';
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

  const [remainingSeconds, setRemainingSeconds] = useState(MATCH_DURATION);
  const timerIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  
  // Guard to prevent multiple submissions
  const hasSubmittedRef = useRef(false);
  const retryCountRef = useRef(0);


  // 2. Result Submission logic
  const submitFinalResult = useCallback(async (snap: TypingSnapshot) => {
    if (hasSubmittedRef.current) return;
    hasSubmittedRef.current = true;

    try {
      // Send one final broadcast
      channel.send({
        type: 'broadcast',
        event: 'gameplay_snapshot',
        payload: {
          player_id: myId,
          wpm: snap.wpm,
          accuracy: snap.accuracy,
          progress: snap.progress,
        }
      });

      setSubmitStatus('Submitting results...');
      
      // Submit to database
      const { data, error } = await supabase.rpc('submit_match_results', {
        p_match_id: matchId,
        p_final_wpm: snap.wpm,
        p_final_accuracy: snap.accuracy,
        p_final_progress: snap.progress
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

  const engineOptions = React.useMemo(() => ({
    manualStartOnly: true,
    onFinish: submitFinalResult
  }), [submitFinalResult]);

  // 3. Typing Engine (Manual Start Only)
  const [{ phase }, store, engineActions] = useTypingEngine(passage, engineOptions);

  // 1. Load the match text from its persisted identity (paragraph key, or word-list seed)
  useEffect(() => {
    let active = true;
    getMatchText({ difficulty, passageKey, textSeed, durationSeconds })
      .then((text) => {
        if (!active) return;
        setPassage(text);
        engineActions.reset(text);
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
  }, [passageKey, difficulty, textSeed, durationSeconds, engineActions]);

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

  // 5. Sync Engine Start & 60s Timer
  useEffect(() => {
    if (!passage) return;

    // Server start time expressed on this browser's clock (offset measured against the database clock).
    const startMs = serverTimeToLocalMs(startedAt);
    
    // Immediately start engine at authoritative time
    engineActions.startNow(startMs);

    // Sync timer UI and force finish at 60s
    if (timerIntervalRef.current) clearInterval(timerIntervalRef.current);
    
    timerIntervalRef.current = setInterval(() => {
      const now = Date.now();
      const elapsedMs = now - startMs;
      const left = Math.max(0, MATCH_DURATION - Math.floor(elapsedMs / 1000));
      
      setRemainingSeconds(left);

      if (left === 0) {
        if (timerIntervalRef.current) clearInterval(timerIntervalRef.current);
        engineActions.forceFinish(); // this triggers onFinish -> submitFinalResult
      }
    }, 250);

    return () => {
      if (timerIntervalRef.current) clearInterval(timerIntervalRef.current);
    };
  }, [passage, startedAt, MATCH_DURATION, engineActions]);

  // 6. Global Keydown
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (['Space', 'ArrowUp', 'ArrowDown', 'Tab'].includes(e.code)) e.preventDefault();
      
      // Block typing if finished
      if (phase === 'finished') return;
      
      engineActions.onKey(e.key);
    };
    document.addEventListener('keydown', handleGlobalKeyDown);
    return () => document.removeEventListener('keydown', handleGlobalKeyDown);
  }, [engineActions, phase]);

  // 7. Throttled Broadcasting of Local State
  useEffect(() => {
    if (!passage || phase === 'finished') return;
    
    let lastSend = 0;
    const unsub = store.subscribeStats((snap) => {
      const now = Date.now();
      // Throttle to max 4 times per second (250ms)
      if (now - lastSend > 250) {
        lastSend = now;
        channel.send({
          type: 'broadcast',
          event: 'gameplay_snapshot',
          payload: {
            player_id: myId,
            wpm: snap.wpm,
            accuracy: snap.accuracy,
            progress: snap.progress,
          }
        });
      }
    });

    return unsub;
  }, [passage, store, channel, myId, phase]);

  if (loading) {
    return <div className="text-white/50 text-sm font-bold uppercase tracking-widest animate-pulse">Loading Arena...</div>;
  }

  if (error) {
    return <div className="text-red-400 font-bold">{error}</div>;
  }

  return (
    <div className="w-full max-w-5xl flex flex-col gap-6">
      
      {/* Opponent HUD (Top) */}
      <div className="w-full max-w-2xl mx-auto">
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
        <div
          className="rounded-xl outline-none px-6 py-6 cursor-text relative"
          style={{ background: 'transparent' }}
        >
          <TypingTextRenderer
            passage={passage}
            store={store}
            finished={phase === 'finished'}
          />
        </div>

      </div>

    </div>
  );
}
