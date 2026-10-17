'use client';

import { useEffect, useState, useCallback, useRef } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { MdArrowBack, MdCheck, MdExitToApp, MdOutlineErrorOutline } from 'react-icons/md';
import { createClient } from '@/lib/supabase/client';
import { serverTimeToLocalMs, syncServerClock } from '@/lib/serverClock';
import type { User, RealtimeChannel } from '@supabase/supabase-js';
import MatchArena from '@/components/1v1/MatchArena';
import MatchResults from '@/components/1v1/MatchResults';
import Avatar from '@/components/Avatar';

interface MatchPlayer {
  id: string;
  user_id: string | null;
  guest_id: string | null;
  display_name: string;
  player_slot: number;
  is_host: boolean;
  ready_at: string | null;
  left_at: string | null;
  last_heartbeat_at?: string | null;
}

interface MatchState {
  id: string;
  room_code: string;
  status: 'waiting' | 'ready' | 'countdown' | 'active' | 'completed' | 'cancelled';
  started_at: string | null;
  passage_key?: string | null;
  difficulty?: 'easy' | 'hard';
  text_seed?: number | null;
  duration_seconds?: number | null;
}

const sameInstant = (a?: string | null, b?: string | null) =>
  (a ? new Date(a).getTime() : null) === (b ? new Date(b).getTime() : null);

/**
 * Merge an authoritative DB match row into local state.
 *  - completed / cancelled are terminal and never reverted.
 *  - local 'active' is derived from the countdown clock; the DB keeps saying
 *    'countdown' until set_match_active lands, so that must not regress the arena.
 *  - identical status + start time returns the same object (no re-render, no timer reset).
 */
function mergeMatch(prev: MatchState | null, next: MatchState): MatchState {
  if (!prev) return next;
  if (prev.status === 'completed' || prev.status === 'cancelled') return prev;
  if (prev.status === 'active' && next.status === 'countdown') return prev;
  if (prev.status === next.status && sameInstant(prev.started_at, next.started_at)) return prev;
  return { ...prev, ...next };
}

// A rematch navigates from one lobby id to another. Keying by id guarantees a fresh
// component instance (state, channel, timers) for every match.
export default function LobbyPage({ params }: { params: { id: string } }) {
  return <LobbyRoom key={params.id} matchId={params.id} />;
}

function LobbyRoom({ matchId }: { matchId: string }) {
  const router = useRouter();
  const supabase = createClient();

  const [user, setUser] = useState<User | null>(null);
  const [match, setMatch] = useState<MatchState | null>(null);
  const [players, setPlayers] = useState<MatchPlayer[]>([]);
  // Chosen DiceBear avatars of the participants, keyed by match_players.id (server-provided).
  const [avatars, setAvatars] = useState<Record<string, { style: string | null; seed: string | null }>>({});
  const playersKey = players.map((p) => p.id).join(',');
  useEffect(() => {
    if (!playersKey) return;
    let on = true;
    createClient()
      .rpc('get_match_avatars', { p_match_id: matchId })
      .then(({ data, error }) => {
        if (!on || error || !Array.isArray(data)) return;
        setAvatars(Object.fromEntries(data.map((r: any) => [r.player_id, { style: r.avatar_style, seed: r.avatar_seed }])));
      });
    return () => { on = false; };
  }, [matchId, playersKey]);
  
  // Realtime state
  const [onlineUsers, setOnlineUsers] = useState<Set<string>>(new Set());
  const channelRef = useRef<RealtimeChannel | null>(null);
  // Same channel, but as state so children re-render once it is really subscribed.
  const [channel, setChannel] = useState<RealtimeChannel | null>(null);
  const userRef = useRef<User | null>(null);
  // Skew-free liveness fallback: when did we last see each player's heartbeat change?
  const heartbeatSeenRef = useRef<Record<string, { hb: string; at: number }>>({});

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [forfeiting, setForfeiting] = useState(false);
  // 1-second tick while in the lobby so the emergency-exit countdown (30 s after Ready) can unlock.
  const [, setLobbyTick] = useState(0);
  const lobbyStatus = match?.status;
  useEffect(() => {
    if (lobbyStatus !== 'waiting' && lobbyStatus !== 'ready') return;
    const t = setInterval(() => setLobbyTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [lobbyStatus]);
  const [, setTick] = useState(0);
  
  // Countdown state
  const [countdown, setCountdown] = useState<number | null>(null);

  // Fetch initial state
  const fetchLobbyState = useCallback(async (currentUser: User, silent = false) => {
    try {
      // 1. Fetch match
      const { data: matchData, error: matchError } = await supabase
        .from('matches')
        .select('*')
        .eq('id', matchId)
        .single();

      if (matchError) throw new Error('Match not found or access denied.');

      // 2. Fetch players
      const { data: playersData, error: playersError } = await supabase
        .from('match_players')
        .select('*')
        .eq('match_id', matchId)
        .is('left_at', null)
        .order('player_slot', { ascending: true });

      if (playersError) throw new Error('Failed to load participants.');

      // 3. Ensure current user is actually a participant
      const isParticipant = playersData.some(
        (p) => p.user_id === currentUser.id || p.guest_id === currentUser.id
      );

      if (!isParticipant) {
        throw new Error('You are not a participant in this room.');
      }

      const now = Date.now();
      for (const p of playersData as MatchPlayer[]) {
        const key = p.user_id || p.guest_id;
        if (key && p.last_heartbeat_at) {
          const seen = heartbeatSeenRef.current[key];
          if (!seen || seen.hb !== p.last_heartbeat_at) {
            heartbeatSeenRef.current[key] = { hb: p.last_heartbeat_at, at: now };
          }
        }
      }

      setMatch((prev) => mergeMatch(prev, matchData as MatchState));
      setPlayers((prev) =>
        JSON.stringify(prev) === JSON.stringify(playersData) ? prev : (playersData as MatchPlayer[])
      );
      setLoading(false);
      return { matchData, playersData };
    } catch (err: any) {
      console.error(err);
      // Background reconciliation must never replace a working screen with an error page.
      if (!silent) {
        setError(err.message || 'Error loading lobby.');
        setLoading(false);
      }
      return null;
    }
  }, [matchId, supabase]);

  // Re-read authoritative state (Realtime hints, subscription, and the poll fallback).
  const syncLobby = useCallback(() => {
    const u = userRef.current;
    if (u) void fetchLobbyState(u, true);
  }, [fetchLobbyState]);

  useEffect(() => {
    userRef.current = user;
  }, [user]);

  // Auth and Data initialization
  useEffect(() => {
    let active = true;

    const initialiseLobby = async () => {
      const { data: { session }, error: sessionError } = await supabase.auth.getSession();
      if (!active) return;

      if (sessionError || !session?.access_token) {
        router.replace('/1v1');
        return;
      }

      const { data: { user: verifiedUser }, error: userError } = await supabase.auth.getUser();
      if (!active) return;

      if (userError || !verifiedUser) {
        router.replace('/1v1');
        return;
      }

      setUser(verifiedUser);
      void fetchLobbyState(verifiedUser);
    };

    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      if (!active) return;
      if (!session?.user) {
        router.replace('/1v1');
        return;
      }
      setUser(session.user);
    });

    void initialiseLobby();

    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, [fetchLobbyState, router, supabase.auth]);

  // Send Heartbeat every 5 seconds to prove we are connected
  const isMatchLoaded = !!match;
  const userId = user?.id;
  useEffect(() => {
    if (!isMatchLoaded || !userId) return;
    
    const sendHeartbeat = async () => {
      const { error } = await supabase.rpc('lobby_heartbeat', { p_match_id: matchId });
      if (error) console.error(error);
    };

    // Initial heartbeat
    sendHeartbeat();

    const interval = setInterval(sendHeartbeat, 5000);

    return () => clearInterval(interval);
  }, [isMatchLoaded, userId, matchId, supabase]);

  // Keep this browser's offset to the database clock fresh: countdown and match timer run on server time.
  useEffect(() => {
    if (!userId) return;
    void syncServerClock(supabase);
    const interval = setInterval(() => void syncServerClock(supabase), 60000);
    return () => clearInterval(interval);
  }, [userId, supabase]);

  // Opponent Disconnect Timer (Wait 15s before asking DB to reconcile)
  useEffect(() => {
    if (!match || !user || players.length < 2 || match.status === 'completed') return;
    
    // Find opponent
    const opponent = players.find(p => p.user_id !== user.id && p.guest_id !== user.id);
    if (!opponent) return;

    const opponentId = opponent.user_id || opponent.guest_id;
    if (!opponentId) return;

    // If opponent drops from Presence, start the 15-second grace period timer
    if (!onlineUsers.has(opponentId)) {
      const timeout = setTimeout(async () => {
        // Only the DB decides if they are truly stale based on last_heartbeat_at.
        const { error } = await supabase.rpc('cleanup_stale_players', { p_match_id: matchId });
        if (error) {
          console.error(error);
        } else {
          fetchLobbyState(user);
        }
      }, 15000);

      // If they reconnect before 15s, this effect cleans up and cancels the timeout!
      return () => clearTimeout(timeout);
    }
  }, [onlineUsers, players, match, user, matchId, supabase, fetchLobbyState]);

  // Authoritative reconciliation. Broadcast and Presence are best-effort hints; the database
  // row is the truth. While the match is live in any phase, re-read it on a short interval so a
  // missed Broadcast (late subscription, brief disconnect, torn-down channel) can never leave a
  // client stuck in the lobby, on a dead arena, or without the countdown.
  const matchStatus = match?.status;
  useEffect(() => {
    if (!userId || !matchStatus || matchStatus === 'completed' || matchStatus === 'cancelled') return;
    const interval = setInterval(() => {
      syncLobby();
      setTick((t) => t + 1);
    }, matchStatus === 'active' ? 3000 : 2000);
    return () => clearInterval(interval);
  }, [matchStatus, userId, syncLobby]);

  // Overdue safety net: if the opponent never submits a result, the server (migration 018) closes the
  // match with a 0 result for them once duration + 30s has passed. Ask it to do so, then re-read.
  const activeStartedAt = match?.started_at;
  const activeDuration = match?.duration_seconds ?? 60;
  useEffect(() => {
    if (!user || matchStatus !== 'active' || !activeStartedAt) return;
    const run = async () => {
      const { error } = await supabase.rpc('cleanup_stale_players', { p_match_id: matchId });
      if (!error) fetchLobbyState(user);
    };
    let interval: ReturnType<typeof setInterval> | undefined;
    const dueMs = serverTimeToLocalMs(activeStartedAt) + (activeDuration + 32) * 1000;
    const timer = setTimeout(() => {
      void run();
      interval = setInterval(() => void run(), 5000);
    }, Math.max(0, dueMs - Date.now()));
    return () => {
      clearTimeout(timer);
      if (interval) clearInterval(interval);
    };
  }, [user, matchStatus, activeStartedAt, activeDuration, matchId, supabase, fetchLobbyState]);

  // Realtime Subscription. Keyed on the user's id, NOT the user object: auth events replace the
  // object (tab focus, token refresh), which used to tear the channel down and rebuild it mid-match.
  useEffect(() => {
    if (loading || error || !isMatchLoaded || !userId) return;

    const channel = supabase.channel(`room:${matchId}`, {
      config: {
        private: true,
        presence: {
          key: userId,
        },
      },
    });

    channel
      .on('presence', { event: 'sync' }, () => {
        const newState = channel.presenceState();
        const onlineIds = new Set<string>();
        for (const id in newState) {
          onlineIds.add(id);
        }
        setOnlineUsers(onlineIds);
      })
      .on('presence', { event: 'join' }, ({ key }) => {
        setOnlineUsers((prev) => new Set(prev).add(key));
      })
      .on('presence', { event: 'leave' }, ({ key }) => {
        setOnlineUsers((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
        // Disconnect reconciliation is handled safely by the Opponent Disconnect Timer above
        // which gives a 15-second grace period before triggering cleanup_stale_players.
      })
      .on('broadcast', { event: 'player_state_changed' }, () => {
        // Someone's readiness changed, or they joined/left. Re-read authoritative state.
        syncLobby();
      })
      .on('broadcast', { event: 'match_status_changed' }, () => {
        // A hint only: never trust the payload, read the authoritative row.
        syncLobby();
      });

    channel.subscribe(async (status) => {
      if (status === 'SUBSCRIBED') {
        setChannel(channel);
        await channel.track({ online_at: new Date().toISOString() });
        // We may have subscribed after the relevant event already happened: reconcile now.
        syncLobby();
        // Let others know we are here
        channel.send({
          type: 'broadcast',
          event: 'player_state_changed',
          payload: { action: 'joined' }
        });
      }
    });

    channelRef.current = channel;

    return () => {
      channel.unsubscribe();
      channelRef.current = null;
      setChannel((current) => (current === channel ? null : current));
    };
  }, [loading, error, isMatchLoaded, matchId, supabase, userId, syncLobby]);

  // Handle Countdown Logic locally when match is in 'countdown'
  const countdownStatus = match?.status;
  const countdownStartedAt = match?.started_at;
  useEffect(() => {
    if (countdownStatus !== 'countdown' || !countdownStartedAt) {
      setCountdown(null);
      return;
    }

    const interval = setInterval(() => {
      const startMs = serverTimeToLocalMs(countdownStartedAt); // server start time on this browser's clock
      const now = Date.now();
      const diff = startMs - now;
      
      if (diff <= 0) {
        // Time has passed! Move to active.
        setCountdown(0);
        setMatch((prev) => prev ? { ...prev, status: 'active' } : null);
        clearInterval(interval);
        
        // Notify the DB that the match has officially started
        supabase.rpc('set_match_active', { p_match_id: matchId })
          .then(({ error }) => {
            if (error) console.error('Failed to set match active:', error);
          });
      } else {
        setCountdown(Math.ceil(diff / 1000));
      }
    }, 100);

    return () => clearInterval(interval);
  }, [countdownStatus, countdownStartedAt, matchId, supabase]);

  const handleToggleReady = async () => {
    if (!match || !user) return;
    
    const me = players.find(p => p.user_id === user.id || p.guest_id === user.id);
    if (!me) return;

    const isCurrentlyReady = !!me.ready_at;
    const newReadyState = !isCurrentlyReady;

    try {
      const { data, error } = await supabase.rpc('set_player_ready', {
        p_match_id: matchId,
        p_is_ready: newReadyState
      });

      if (error) throw error;

      // Optimistically update local player state
      setPlayers(prev => prev.map(p => 
        p.id === me.id ? { ...p, ready_at: newReadyState ? new Date().toISOString() : null } : p
      ));

      // Broadcast to opponent
      channelRef.current?.send({
        type: 'broadcast',
        event: 'player_state_changed',
        payload: { action: 'ready_toggled' }
      });

      // If the RPC returned a status change (e.g., to countdown), broadcast it.
      if (data && data.status && data.status !== match.status) {
        setMatch(prev => prev ? mergeMatch(prev, { ...prev, status: data.status, started_at: data.started_at }) : null);
        channelRef.current?.send({
          type: 'broadcast',
          event: 'match_status_changed',
          payload: { status: data.status, started_at: data.started_at }
        });
      }

    } catch (err) {
      console.error(err);
      alert('Failed to update ready state.');
    }
  };

  // Explicit Forfeit during a live match: the server completes the match immediately and
  // names the opponent winner. Unlike "Leave Room" this keeps the session (guests included)
  // so the player can still see Results and request a rematch.
  const handleForfeit = async () => {
    if (forfeiting) return;
    const inCountdown = match?.status === 'countdown';
    const prompt = inCountdown
      ? 'Leave now and forfeit? Your opponent will win immediately.'
      : 'Forfeit this match? Your opponent will win immediately.';
    if (!window.confirm(prompt)) return;

    setForfeiting(true);
    try {
      const { error } = await supabase.rpc('forfeit_match', { p_match_id: matchId });
      if (error) throw error;

      channelRef.current?.send({
        type: 'broadcast',
        event: 'match_status_changed',
        payload: { status: 'completed' },
      });
      setMatch((prev) => (prev ? { ...prev, status: 'completed' } : null));
    } catch (err: any) {
      console.error(err);
      setForfeiting(false);
      const message: string = err?.message || 'Failed to forfeit the match.';
      if (message.includes('not in progress')) {
        // The match was reset or already ended on the server: re-read the real state
        // (this returns the player to the lobby / Results instead of a dead arena).
        syncLobby();
        alert('This match is no longer in progress.');
      } else {
        alert(message);
      }
    }
  };

  const handleLeaveRoom = async (emergency = false) => {
    try {
      // Call leave RPC. A Ready player cannot leave normally (the server refuses): stay in the room.
      const { error: leaveError } = await supabase.rpc('leave_1v1_room', { p_match_id: matchId, p_emergency: emergency });
      if (leaveError) {
        alert(leaveError.message);
        return;
      }
      
      // Notify opponent
      channelRef.current?.send({
        type: 'broadcast',
        event: 'player_state_changed',
        payload: { action: 'left' }
      });

      // If user is guest, explicitly sign them out so identity doesn't persist
      if (user?.is_anonymous) {
        await supabase.auth.signOut();
      }

      router.push('/1v1');
    } catch (err) {
      console.error(err);
      // Fallback
      router.push('/1v1');
    }
  };

  // A player is "connected" if Presence says so OR their server heartbeat changed within the
  // last 12s (Presence alone flickers to "Disconnected" whenever a channel is re-created).
  const isOnline = (id?: string | null) => {
    if (!id) return false;
    if (onlineUsers.has(id)) return true;
    const seen = heartbeatSeenRef.current[id];
    return !!seen && Date.now() - seen.at < 12000;
  };

  if (loading) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-black">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-indigo-500 border-t-transparent" />
      </main>
    );
  }

  if (error || !match) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-black">
        <div className="flex flex-col items-center gap-4">
          <MdOutlineErrorOutline size={40} className="text-red-400" />
          <p className="text-white/60">{error || 'Room unavailable.'}</p>
          <Link href="/1v1" className="text-indigo-400 hover:underline">
            Return to 1v1 Menu
          </Link>
        </div>
      </main>
    );
  }

  if (match.status === 'cancelled') {
    return (
      <main className="flex min-h-screen items-center justify-center bg-black">
        <div className="flex flex-col items-center gap-4">
          <MdOutlineErrorOutline size={40} className="text-red-400" />
          <p className="text-white/60">This room has been cancelled.</p>
          <button onClick={() => void handleLeaveRoom()} className="text-indigo-400 hover:underline">
            Return to 1v1 Menu
          </button>
        </div>
      </main>
    );
  }

  if (match.status === 'active' || match.status === 'completed') {
    const myPlayer = players.find(p => p.user_id === user?.id || p.guest_id === user?.id);
    const opponent = players.find(p => p.user_id !== user?.id && p.guest_id !== user?.id);
    const oppInfo = opponent ? { id: opponent.user_id || opponent.guest_id!, name: opponent.display_name, isGuest: !opponent.user_id, avatarStyle: avatars[opponent.id]?.style ?? null, avatarSeed: avatars[opponent.id]?.seed ?? null } : undefined;
    const isOppOnline = oppInfo ? isOnline(oppInfo.id) : false;

    if (match.status === 'completed') {
      return (
        <main className="flex min-h-screen items-center justify-center bg-black relative">
           <div className="absolute inset-0 opacity-20" style={{ backgroundImage: "url('/wallpapers/1v1_page.jpg')", backgroundSize: 'cover' }} />
           <div className="absolute inset-0 bg-black/80 backdrop-blur-md" />
           <div className="relative z-10 w-full px-6 flex justify-center">
             <MatchResults supabase={supabase} matchId={matchId} myId={myPlayer?.user_id || myPlayer?.guest_id!} channel={channel} />
           </div>
        </main>
      );
    }

    return (
      <main className="flex min-h-screen items-center justify-center relative" style={{ background: '#323437' }}>
        {/* Typing screens are distraction-free: solid charcoal, no wallpaper or blur. */}
        
        {/* Header */}
        <div className="absolute top-0 left-0 w-full p-6 flex justify-between items-center z-20">
          <div className="flex items-center gap-4">
            <div className="px-4 py-2 rounded-xl bg-white/5 border border-white/10 flex flex-col">
              <span className="text-[10px] uppercase tracking-widest text-white/40">Room Code</span>
              <span className="text-xl font-mono tracking-widest font-bold text-indigo-400">
                {match.room_code}
              </span>
            </div>
            <span className="text-xs font-bold uppercase tracking-widest text-green-400 flex items-center gap-2">
              <div className="w-2 h-2 rounded-full bg-green-400 animate-pulse" />
              LIVE
            </span>
          </div>
          <button
            onClick={handleForfeit}
            disabled={forfeiting}
            className="flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-bold text-red-400 bg-red-400/10 hover:bg-red-400/20 transition-colors disabled:opacity-50"
          >
            <MdExitToApp size={16} />
            {forfeiting ? 'Forfeiting...' : 'Forfeit'}
          </button>
        </div>

        <div className="relative z-10 w-full px-6 flex justify-center items-center min-h-[calc(100vh-10rem)]">
          {channel && myPlayer && match.started_at && (match.difficulty === 'easy' ? match.text_seed != null : !!match.passage_key) ? (
            <MatchArena 
              supabase={supabase}
              channel={channel}
              matchId={matchId}
              passageKey={match.passage_key}
              difficulty={match.difficulty}
              textSeed={match.text_seed}
              durationSeconds={match.duration_seconds}
              startedAt={match.started_at}
              myId={myPlayer.user_id || myPlayer.guest_id!}
              opponentInfo={oppInfo}
              isOpponentOnline={isOppOnline}
              me={{ name: myPlayer.display_name, avatarStyle: avatars[myPlayer.id]?.style ?? null, avatarSeed: avatars[myPlayer.id]?.seed ?? null }}
              onMatchCompleted={() => {
                setMatch(prev => prev ? { ...prev, status: 'completed' } : null);
              }}
            />
          ) : (
            <div className="text-white">Loading Arena...</div>
          )}
        </div>
      </main>
    );
  }

  const me = players.find(p => p.user_id === user?.id || p.guest_id === user?.id);
  const myReady = !!me?.ready_at;
  const emergencyOpen = myReady && !!me?.ready_at && Date.now() - Date.parse(me.ready_at) >= 30000;

  const player1 = players.find(p => p.player_slot === 1);
  const player2 = players.find(p => p.player_slot === 2);

  const isPlayer1Online = player1 && isOnline(player1.user_id || player1.guest_id);
  const isPlayer2Online = player2 && isOnline(player2.user_id || player2.guest_id);

  return (
    <main
      className="relative flex min-h-screen w-full items-center justify-center bg-black"
    >
      {/* Background (simple) */}
      <div className="absolute inset-0 opacity-20" style={{ backgroundImage: "url('/wallpapers/1v1_page.jpg')", backgroundSize: 'cover' }} />
      <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" />

      {/* Header */}
      <div className="absolute top-0 left-0 w-full p-6 flex justify-between items-center z-20">
        {/* Leave / Forfeit sits top-left (where people instinctively look for it). */}
        <button
          onClick={match.status === 'countdown' ? handleForfeit : () => void handleLeaveRoom(myReady)}
          disabled={forfeiting || (myReady && match.status !== 'countdown' && !emergencyOpen)}
          title={myReady && match.status !== 'countdown' && !emergencyOpen ? 'You are ready, so you cannot leave. An emergency exit unlocks 30 seconds after pressing Ready.' : undefined}
          className="relative z-[60] flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-bold text-red-400 bg-red-400/10 hover:bg-red-400/20 transition-colors disabled:opacity-50"
        >
          <MdExitToApp size={16} />
          {match.status === 'countdown'
            ? (forfeiting ? 'Forfeiting...' : 'Forfeit')
            : myReady ? (emergencyOpen ? 'Emergency exit' : 'Ready — locked in') : 'Leave Room'}
        </button>

        <div className="flex items-center gap-4">
          <div className="px-4 py-2 rounded-xl bg-white/5 border border-white/10 flex flex-col">
            <span className="text-[10px] uppercase tracking-widest text-white/40">Room Code</span>
            <span className="text-xl font-mono tracking-widest font-bold text-indigo-400">
              {match.room_code}
            </span>
          </div>
          <span className="text-xs font-bold uppercase tracking-widest text-white/20">
            {match.status}
          </span>
          <span
            className="rounded-md px-2 py-1 text-[10px] font-black uppercase tracking-widest text-indigo-200"
            style={{ background: 'rgba(99,102,241,0.2)', border: '1px solid rgba(99,102,241,0.35)' }}
            title="Difficulty is set by the room creator"
          >
            {match.difficulty === 'easy' ? 'Easy · random words' : 'Hard · paragraphs'} · {match.duration_seconds ?? 60}s
          </span>
        </div>
      </div>

      {/* Main Lobby Area */}
      <div className="relative z-10 w-full max-w-4xl flex flex-col items-center gap-16 px-6">
        
        {/* Countdown Overlay */}
        {match.status === 'countdown' && (
          <div className="absolute inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-md rounded-3xl">
            <div className="text-[120px] font-black text-white" style={{ textShadow: '0 0 40px rgba(99,102,241,0.5)' }}>
              {countdown}
            </div>
          </div>
        )}

        {/* Players Grid */}
        <div className="grid grid-cols-1 md:grid-cols-2 w-full gap-8">
          {/* Player 1 (Host) */}
          <PlayerCard 
            title="Player 1"
            player={player1} 
            isOnline={!!isPlayer1Online} 
            isMe={me?.id === player1?.id}
            avatar={player1 ? avatars[player1.id] : undefined}
          />

          {/* Player 2 */}
          <PlayerCard 
            title="Player 2"
            player={player2} 
            isOnline={!!isPlayer2Online} 
            isMe={me?.id === player2?.id}
            avatar={player2 ? avatars[player2.id] : undefined}
          />
        </div>

        {/* Action Area */}
        <div className="flex flex-col items-center gap-4">
          <button
            onClick={handleToggleReady}
            disabled={myReady}
            title={myReady ? 'Ready cannot be withdrawn' : undefined}
            className="px-12 py-4 rounded-2xl font-black uppercase tracking-widest text-sm transition-all"
            style={{
              background: myReady ? 'rgba(34, 197, 94, 0.2)' : 'linear-gradient(135deg, #6366f1, #a855f7)',
              color: myReady ? '#4ade80' : '#fff',
              border: myReady ? '1px solid rgba(34, 197, 94, 0.4)' : 'none',
              boxShadow: myReady ? 'none' : '0 8px 32px rgba(99, 102, 241, 0.4)',
              transform: myReady ? 'scale(0.98)' : 'scale(1)',
            }}
          >
            {myReady ? 'Ready' : 'Press to Ready'}
          </button>
          <p className="text-xs text-white/30 uppercase tracking-widest font-semibold">
            {players.length < 2 ? 'Waiting for opponent...' : 'Both players must be ready'}
          </p>
        </div>

      </div>
    </main>
  );
}

function PlayerCard({ title, player, isOnline, isMe, avatar }: { title: string; player?: MatchPlayer; isOnline: boolean; isMe: boolean; avatar?: { style: string | null; seed: string | null } }) {
  if (!player) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 p-8 rounded-3xl border border-white/5 bg-white/[0.02] h-64 border-dashed">
        <div className="h-12 w-12 rounded-full border-2 border-white/10 animate-pulse flex items-center justify-center">
          <span className="text-white/10 text-xs">?</span>
        </div>
        <p className="text-white/20 font-bold uppercase tracking-widest text-xs">Waiting for {title}</p>
      </div>
    );
  }

  const isReady = !!player.ready_at;

  return (
    <div className="relative flex flex-col items-center justify-center gap-4 p-8 rounded-3xl border border-white/10 bg-black/40 h-64 overflow-hidden">
      
      {/* Ready Background Glow */}
      {isReady && (
        <div className="absolute inset-0 bg-green-500/10 opacity-50" />
      )}

      {/* Online indicator */}
      <div className="absolute top-5 right-5 flex items-center gap-2">
        <div className={`h-2 w-2 rounded-full ${isOnline ? 'bg-green-400' : 'bg-red-400'}`} />
        <span className="text-[10px] uppercase font-bold text-white/30 tracking-widest">
          {isOnline ? 'Connected' : 'Disconnected'}
        </span>
      </div>

      <div className="flex flex-col items-center gap-2 z-10">
        <Avatar style={avatar?.style} seed={avatar?.seed} name={player.display_name} size={64} />
        
        <div className="text-center">
          <h2 className="text-xl font-bold text-white flex items-center gap-2 justify-center">
            {player.display_name}
            {isMe && <span className="text-[10px] bg-white/10 text-white/50 px-2 py-0.5 rounded-full uppercase">You</span>}
          </h2>
          <div className="flex gap-2 justify-center mt-1">
            {player.is_host && <span className="text-[10px] text-amber-400 uppercase tracking-widest font-bold">Host</span>}
            {!player.user_id && player.guest_id && <span className="text-[10px] text-white/30 uppercase tracking-widest font-bold">Guest</span>}
          </div>
        </div>
      </div>

      {isReady && (
        <div className="absolute bottom-0 w-full py-3 bg-green-500/20 border-t border-green-500/30 flex justify-center items-center gap-2 text-green-400 z-10">
          <MdCheck size={18} />
          <span className="text-xs font-black uppercase tracking-widest">Ready</span>
        </div>
      )}
    </div>
  );
}
