-- Migration: 1v1 Room and Match Foundation
-- Description: Creates matches and match_players tables with strict constraints, RLS, and safe guest support.

-- 1. Create `matches` table (without circular foreign key initially)
CREATE TABLE IF NOT EXISTS public.matches (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    room_code TEXT NOT NULL CHECK (room_code ~ '^[0-9]{4}$'),
    created_by_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    mode TEXT NOT NULL CHECK (mode IN ('1v1')),
    status TEXT NOT NULL CHECK (status IN ('waiting', 'ready', 'countdown', 'active', 'completed', 'cancelled')),
    passage_key TEXT,
    duration_seconds INT NOT NULL DEFAULT 60 CHECK (duration_seconds > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at TIMESTAMPTZ,
    ended_at TIMESTAMPTZ,
    winner_player_id UUID -- Foreign key added later to prevent circular dependency issues
);

-- 2. Create `match_players` table
CREATE TABLE IF NOT EXISTS public.match_players (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    match_id UUID NOT NULL REFERENCES public.matches(id) ON DELETE CASCADE,
    user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
    guest_id UUID,
    display_name TEXT NOT NULL,
    player_slot INT NOT NULL CHECK (player_slot IN (1, 2)),
    is_host BOOLEAN NOT NULL DEFAULT false,
    ready_at TIMESTAMPTZ,
    joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    left_at TIMESTAMPTZ,
    final_wpm NUMERIC CHECK (final_wpm >= 0),
    final_accuracy NUMERIC CHECK (final_accuracy >= 0 AND final_accuracy <= 100),
    final_progress NUMERIC CHECK (final_progress >= 0),
    finished_at TIMESTAMPTZ,
    
    -- Constraint: Participant must be either an authenticated user OR a guest, not both, not neither.
    CONSTRAINT check_guest_or_user CHECK (
        (user_id IS NOT NULL AND guest_id IS NULL) OR 
        (user_id IS NULL AND guest_id IS NOT NULL)
    ),
    
    -- Constraint: Two players cannot occupy the same slot in a single match
    CONSTRAINT unique_match_slot UNIQUE (match_id, player_slot),
    
    -- Constraint: Authenticated user cannot join the same match twice
    CONSTRAINT unique_match_user UNIQUE (match_id, user_id),
    
    -- Constraint: Guest identity cannot join the same match twice
    CONSTRAINT unique_match_guest UNIQUE (match_id, guest_id)
);

-- 3. Add circular foreign key for winner safely
ALTER TABLE public.matches 
    ADD CONSTRAINT matches_winner_player_id_fkey 
    FOREIGN KEY (winner_player_id) REFERENCES public.match_players(id) ON DELETE SET NULL;

-- 4. Create Partial Unique Index to prevent active/waiting room code collisions
-- Completed or cancelled rooms are excluded, so their codes can be reused later.
CREATE UNIQUE INDEX unique_active_room_code 
    ON public.matches (room_code) 
    WHERE status IN ('waiting', 'ready', 'countdown', 'active');

-- 5. Create Partial Unique Index to enforce exactly ONE host per match
CREATE UNIQUE INDEX unique_host_per_match 
    ON public.match_players (match_id) 
    WHERE is_host = true;

-- 6. Create standard performance indexes
CREATE INDEX idx_matches_status ON public.matches(status);
CREATE INDEX idx_matches_created_by ON public.matches(created_by_user_id);
CREATE INDEX idx_match_players_match_id ON public.match_players(match_id);
CREATE INDEX idx_match_players_user_id ON public.match_players(user_id);

-- 7. Enable Row Level Security (RLS)
ALTER TABLE public.matches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.match_players ENABLE ROW LEVEL SECURITY;

-- 8. RLS Policies
-- NOTE: Anonymous users (guests) intentionally have NO baseline policies granting them SELECT, INSERT, or UPDATE.
-- In Prompt 4, Realtime Edge Functions or RPCs (SECURITY DEFINER) will act on behalf of guests.

-- Policy: Authenticated users can view matches they are participating in
CREATE POLICY "Users can view matches they participate in" ON public.matches
    FOR SELECT TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.match_players mp
            WHERE mp.match_id = id AND mp.user_id = auth.uid()
        )
        OR created_by_user_id = auth.uid()
    );

-- Policy: Authenticated users can view participants of matches they are in
CREATE POLICY "Users can view participants of their matches" ON public.match_players
    FOR SELECT TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.match_players self
            WHERE self.match_id = match_id AND self.user_id = auth.uid()
        )
    );

-- Policy: Authenticated users can create matches
CREATE POLICY "Users can create matches" ON public.matches
    FOR INSERT TO authenticated
    WITH CHECK (created_by_user_id = auth.uid());

-- Policy: Authenticated users can join a match
CREATE POLICY "Users can insert themselves as participants" ON public.match_players
    FOR INSERT TO authenticated
    WITH CHECK (user_id = auth.uid());

-- Policy: Authenticated users can update their OWN participant records (e.g. ready_at)
CREATE POLICY "Users can update their own participant record" ON public.match_players
    FOR UPDATE TO authenticated
    USING (user_id = auth.uid())
    WITH CHECK (user_id = auth.uid());

-- Note: Updating `matches` (e.g., status, winner) is intentionally restricted from direct client-side updates.
-- Only server-side RPCs or triggers should mutate match state moving forward to prevent cheating.
