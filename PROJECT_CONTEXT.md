# multitype (formerly TypeMaster / KeyFury) — AI Context File (Memory Bank)

> Current status summary: see `NEXT_SESSION_HANDOFF.md`. Newest entries are at the bottom (Prompt 12–16). Older sections below use the former names KeyFury/TypeMaster as history.

---

## Overall Goal
A competitive typing speed web app featuring **1v1** and **Team Deathmatch** modes, utilizing real-time WebSocket syncing for a zero-delay experience.

---

## AI Directive
> **CRITICAL RULE:** Every time you make a change to the codebase, dependencies, or project architecture, you must update this file to reflect the current state before completing the task.

### Current Project Health
✅ The project is running, all TypeScript/build errors have been resolved, and the website is starting/working.
✅ **/1v1 authentication issue resolved and manually verified (Prompt 4 follow-up):** The root cause was Prompt 4 RPCs reading legacy `request.jwt.claim.*` settings directly. A valid browser session could therefore reach an RPC while its direct claim lookup returned NULL and raised `Not authenticated`. After applying `supabase/migrations/20260907000002_fix_1v1_rpc_jwt_claims.sql`, the RPCs use Supabase’s supported `auth.uid()` and `auth.jwt()` helpers while preserving `SECURITY DEFINER`, grants, validation, and RLS. No public policies, client IDs, or service keys were added.

✅ **Prompt 2 Completed (Username Persistence & UI State):**
1. **Username persistence:** Verified that `ProfileForm` correctly updates `user_metadata` and the `/1v1` page retrieves it securely using `getUser()`. The apparent "persistence" bug was actually caused by registered users being accidentally converted into anonymous guests due to a stale UI auth state check.
2. **Authenticated UI state:** `middleware.ts`, `NavBar.tsx`, `src/app/page.tsx`, and `/1v1` have been thoroughly audited and hardened to explicitly check `!user.is_anonymous`. Logged-in users now accurately see their authenticated state across the app, "NO LOGIN" is hidden on the homepage, and they are never incorrectly forced into the `signInAnonymously()` guest flow.
3. **Matchmaking Rules:** Preserved the original permissive matchmaking (Logged-in or Guest allowed in any combination). Removed the strict identity validation migration (`20260907000003_enforce_guest_rule.sql`) to keep the behavior exactly as requested for Prompt 2.

✅ **Prompt 5B Completed (1v1 Active Match Gameplay Fixes):**
- **Root Cause 1 (Flickering & Timer Resets):** The `page.tsx` Realtime channel `useEffect` included the `match` object in its dependency array. Whenever a broadcast was received, the app re-fetched the lobby state, creating a new `match` object. This triggered the channel effect to clean up (unmount `MatchArena`) and restart (resubscribe and send another broadcast). This caused an infinite loop of unmounts, broadcasts, and fetches, completely resetting the local typing state and 60s timer multiple times a second. Fixed by replacing `match` with a stable `isMatchLoaded` boolean dependency.
- **Root Cause 2 (Local Typing Failure):** In `MatchArena.tsx`, an inline object `{ manualStartOnly: true, onFinish: ... }` was passed to `useTypingEngine`. Because `MatchArena` rendered every 250ms (from the UI timer tick), this object was recreated, causing the `engineActions` and internal `startNow` callbacks to be recreated. This constantly restarted the typing engine's 300ms stats broadcaster before it could ever fire. Fixed by stabilizing the `options` in `useTypingEngine.ts` via a `useRef` and memoizing `engineOptions` in `MatchArena.tsx`.
- **Root Cause 3 (Disconnect Timer Bug):** The opponent disconnect timer in `page.tsx` had an early return for `match.status === 'active'`. If an opponent disconnected during gameplay, `cleanup_stale_players` was never invoked. Fixed by removing `active` from the early return, allowing the server to correctly finalize matches for dropped opponents.

✅ **Prompt 5C Completed (1v1 Active Match Keyboard Fix):**
- **Root Cause (Passage Initialization):** The `useTypingEngine` hook intentionally ignores the `passage` prop changes after the initial mount for performance stability. `MatchArena.tsx` passed an empty string `""` on mount and then dynamically loaded the text. Because `MatchArena.tsx` did not invoke `engineActions.reset(text)` upon successful load, the engine's internal `passageRef.current` remained an empty string. The `onKey` handler correctly aborted early via `if (!p.length) return;`, dropping all keystrokes.
- **The Fix:** Updated `MatchArena.tsx` to explicitly call `engineActions.reset(text)` immediately after resolving `fetchPassages()`. This replicates the exact, proven lifecycle used by `PracticeEngine.tsx`.
- **Manual Verification:** No database migrations were required. The fix safely isolates component lifecycles without altering `useTypingEngine.ts` or modifying `PracticeMode` behavior. Manual browser testing is still required by the user to confirm end-to-end sync in the browser environment.

✅ **Prompt 5D Completed (Final Score & Results Screen):**
- **Final Score Formula:** Implemented `Final Score = WPM × (Accuracy / 100)` for deterministic winner calculation. Progress is displayed for reference only.
- **Server-Authoritative Calculation:** Created migration `20260907000005_final_score_winner.sql` to update `finalize_match_if_ready`. Uses PostgreSQL `NUMERIC` decimal arithmetic (`ROUND((wpm * (accuracy / 100.0))::NUMERIC, 2)`) to ensure exact precision and avoid integer division.
- **Results Screen UI:** Upgraded `MatchResults.tsx` to deterministically render the local player's outcome (`YOU WON`, `YOU LOST`, or `DRAW`) using the persisted `winner_player_id`. The UI recalculates the exact same Final Score to ensure consistency with the DB. 
- **Victory Celebration:** Added a lightweight 2.5s CSS keyframe graffiti-pop animation (`graffiti-pop`) for winners, using pure Tailwind/CSS text-shadow/text-stroke with no heavy dependencies.
- **Manual Verification:** The migration `20260907000005_final_score_winner.sql` **MUST BE MANUALLY APPLIED** in the Supabase SQL Editor by the user. Once applied, manual browser tests for ties and accuracy-vs-wpm battles must be verified.

✅ **Prompt 5E Completed (Layout & Results Screen Transition):**
- **Root Cause (Missing Results Screen):** I discovered two overlapping issues preventing the transition. First, Supabase Realtime does NOT echo broadcasts back to the sender. When the `submit_match_results` RPC successfully returned `status: 'completed'`, the sender broadcasted the `match_status_changed` event but never received it themselves. Second, due to **client-server clock skew**, the client occasionally reaches 60s milliseconds *before* the absolute database server clock reaches 60s. This caused the database to throw its strict anti-cheat `"Premature result submission"` exception. Because `hasSubmittedRef` was locked to `true`, the frontend gave up and never retried, trapping both players in the `FINISHED` overlay forever.
- **Transition & Clock Skew Fix:** Introduced an `onMatchCompleted` callback passed from `page.tsx` down to `MatchArena.tsx` so the sender explicitly updates their own local `match.status` without relying on the broadcast. Furthermore, I implemented an **automatic robust retry mechanism** (`retryCountRef`) inside `submitFinalResult` that smoothly retries up to 5 times (for 7.5 seconds) if the server rejects the submission due to clock skew, ensuring the database eventually accepts it.
- **Layout Fix:** Restructured `MatchArena.tsx` JSX to place the `OpponentStatsBoard` at the top of the container, visually detached. The local player's `LiveStatsBoard` was moved to be immediately above the `TypingTextRenderer`, creating a direct visual hierarchy (`Your Stats -> Your Passage`).
- **Manual Verification:** The user must manually run tests to verify the layout aesthetics and ensure both clients properly transition to the Results screen upon the 60s timer expiration.

⚠️ **Prompt 5 Unresolved Winner/Draw Bug:**
- Prompt 5 gameplay works perfectly (timer, typing, opponent sync).
- Results screen appears correctly at the end of the match for both players.
- **Current unresolved issue:** The winner calculation / result screen consistently displays `DRAW` even when one player has a higher Final Score and should clearly win.
- Detailed diagnostic information and the exact failure state has been captured in `problem2.txt`.
- No fix has been applied during this task.

🛠 **Prompt 6 (DRAW bug fix) — migration `20260907000009_fix_winner_record_check.sql`:**
- **Root cause found by audit (static analysis of the SQL):** migrations 004/005/007/008 guarded winner selection with `IF v_p1 IS NOT NULL AND v_p2 IS NOT NULL`. `v_p1`/`v_p2` are `RECORD`s loaded with `... AND left_at IS NULL`; PostgreSQL's `record IS NOT NULL` is true only if *every* column is non-null, and `left_at` (always NULL by the filter) plus one of `user_id`/`guest_id` (always NULL by CHECK) guarantee it is false. No branch ran, `winner_player_id` stayed NULL, status was still set to `completed`, and the UI showed DRAW. The "opponent left" branches were unreachable for the same reason. The earlier "stuck in countdown" theory in `problem2.txt` does not explain it (status only becomes `completed` inside the finalizer).
- **Migration 009 changes (only `finalize_match_if_ready` and `submit_match_results`):** existence checks use `v_pN.id IS NOT NULL`; both players' `final_wpm`/`final_accuracy` must be non-null before a normal result is finalized (otherwise the match is left open with a WARNING, never a silent draw); Final Score rule and two-decimal NUMERIC rounding unchanged; remaining player wins if opponent left and has a valid result; both-left still cancels. Timing guard corrected: results are rejected only before `started_at + duration_seconds` unless `progress = 100` (migration 008's `+ 10 seconds` wrongly delayed honest submissions by 10s). Added: submissions before `started_at` are rejected; metrics UPDATE additionally guarded by `finished_at IS NULL`.
- **Status:**
  - Implemented locally: YES (file created).
  - Applied to Supabase: NOT VERIFIED — assume NOT applied; must be run manually in the SQL Editor.
  - Verified through browser testing: NO. The DRAW bug must not be considered resolved until the manual test checklist passes against a database where 009 is applied.
- **Open items (separate, not in 009):** security hardening review — migration 000's direct INSERT policies on `matches`/`match_players` are never dropped locally; `finalize_match_if_ready` and `set_match_active` are only revoked `FROM public` (effective `anon`/`authenticated` grants on the remote DB unverified); `set_match_active` has no participant check; server-side plausibility limits on submitted WPM; completion currently relies on a broadcast with no refetch fallback.
- Note: whether migration 008 is deployed remotely is unverified (browser symptoms of a ~10s "Premature result submission" retry period are consistent with it).
- **Update (user-reported):** migration `…009` has since been applied to Supabase by the user (stated in the next task). Browser verification of 009 by the user is not yet recorded here.

🆕 **Prompt 7 — Results formula explainer, Rematch, explicit Forfeit (+20 pts), Homepage loader**
*Status legend: Implemented locally ✅ · Applied to Supabase ❌ NOT verified (must be run manually) · Browser-tested ❌ not yet.*

1. **Final Score explainer (Results screen)** — `src/components/1v1/MatchResults.tsx`: compact glass card "How your score works", formula, rules, and the three examples (95.00 / 72.00 / 81.60). Each player's card shows `wpm × acc% ÷ 100` and a 2-decimal score computed as `round(wpm*acc)/100` (mathematically identical to the DB `ROUND(wpm*(acc/100.0),2)`). The frontend does not decide the winner; it displays the persisted `winner_player_id`. Existing graffiti celebration kept unchanged.
2. **Rematch (DB-backed, idempotent)** — new `rematch_requests` table (one row per original match, `UNIQUE(original_match_id)`, statuses pending/accepted/declined/cancelled/expired, 60s expiry, no direct client access). RPCs: `request_rematch`, `respond_rematch` (recipient only), `cancel_rematch_request`, `get_rematch_state`; internal `create_rematch_match` (new match + fresh `match_players`, host = requester, same new passage for both, identities copied from original rows so Guest/Auth are preserved; original match untouched). Simultaneous requests auto-accept; repeated clicks/accepts return the stored outcome; expiry is evaluated lazily. Client: Results polls `get_rematch_state` every 2.5s (refresh/reconnect safe) and uses a `rematch_updated` Broadcast only as a "refresh now" hint. Both players are sent to `/1v1/lobby/{new_id}`, where the existing Ready → synchronized countdown flow applies (they still press Ready). The lobby page is now keyed by match id so state/channel/timers reset between matches.
3. **Immediate explicit Forfeit** — new `match_players.forfeited_at`, RPC `forfeit_match(uuid)` (caller must be an active participant of an in-progress, already-started match; locks the match row; sets `forfeited_at`; calls the central `finalize_match_if_ready`). `finalize_match_if_ready` was replaced (migration-009 logic preserved) with a forfeit branch: opponent becomes `winner_player_id`, status `completed`, `ended_at` set, forfeiter's already-submitted metrics are left untouched. Forfeiter keeps `left_at IS NULL` so they can still read Results. Lobby page: the live-match "Forfeit" button now calls `forfeit_match` (with a confirm prompt) and no longer signs guests out; "Leave Room" in the lobby is unchanged. A 3s status poll while a match is in progress is a fallback to the best-effort Broadcast so no player stays stuck.
4. **20-point forfeit compensation** — new ledger table `point_transactions(user_id, match_id, reason, points, created_at)` with `UNIQUE(match_id, reason)` (idempotency) and a SELECT-own-rows policy; no client INSERT/UPDATE/DELETE. Awarded inside `finalize_match_if_ready`, only on the completing transition, only when winner and forfeiter both have `user_id IS NOT NULL AND guest_id IS NULL` and both exist in `auth.users` with `is_anonymous = false`. Fixed 20 points, reason `opponent_forfeited`; no deduction, no points for ordinary wins. The Results "+20 points" notice appears only if the ledger row is actually readable for the user. Guest-involved matches finish normally and award nothing.
5. **Homepage loading screen** — `src/components/HomeLoader.tsx` + `.kf-loader*` rules in `globals.css`; adapted from the user-supplied styled-components loader as plain CSS (no new dependency), text "Generating" → "KeyFury" (7 letters re-timed), Poppins 600 via `next/font`. Covers the page from first server paint; hides when `AnimatedBackground` signals its first drawn frame (`keyfury:wallpaper-ready` event / `window.__kfWallpaperReady`), min 900ms on a tab's first visit, 4s hard timeout, fades out then unmounts. **Scope decision:** applied to the homepage only (user's note on the supplied code said "only add in homepage loading"); site-wide / route-level `loading.tsx` was intentionally not added — see open question.
- **Migration to apply manually (SQL Editor):** `supabase/migrations/20260907000010_rematch_forfeit_points.sql` (after 009). Also revokes direct API execution of `finalize_match_if_ready` from `anon`/`authenticated` (it now has reward side effects; internal callers are SECURITY DEFINER).
- **Known limitations:** a winner who was still typing when the opponent forfeited has no recorded metrics (nothing is invented; card shows "No result recorded"); rematch players must press Ready in the new lobby; effective remote grants/policies still unverified; completion path still relies on broadcast + the new poll; the unrelated hardening items listed under Prompt 6 (direct INSERT policies, `set_match_active` participant check, WPM plausibility caps) remain open; leaderboard UI, ordinary-win points and ELO remain future work.
- **Next planned phase:** verify 009/010 in browser, then security-hardening migration, then profiles/points display and the friends-only leaderboard.

### Prompt 3: 1v1 Match Database Foundation
- Completed SQL Schema for `matches` and `match_players`.
- 4-digit unique active room codes, guest vs user identity constraints, host constraints, and safe ON DELETE behavior.
- RLS enforced with restrictive policies. Guest operations deferred to server-side logic in Prompt 4.

### Prompt 4: Realtime 1v1 Room & Lobby Architecture (COMPLETED)
- Completed Supabase Realtime Architecture for the 1v1 Lobby.
- **Guest Auth**: Secure Guest Sessions natively managed via `signInAnonymously()`.
- **Private Channels**: `room:{match_id}` channel synchronized via Supabase Presence and Broadcast with strict `private: true` configuration.
- **Realtime RLS**: Policies on `realtime.messages` strictly enforce authorization.
- **Secure RPCs**: Database mutation orchestrated securely through PostgreSQL `SECURITY DEFINER` RPCs (`create_1v1_room`, `join_1v1_room`, `set_player_ready`, `leave_1v1_room`).
- **Heartbeat & Disconnects**: Implemented 5-second `lobby_heartbeat()` broadcasts. Disconnects invoke an idempotent reconciliation flow preventing stale sessions.
- **Secure Reconnect**: Supported secure rejoin/reconnect paths leveraging JWTs rather than blindly trusting client states.
- **Readiness State**: Authoritative readiness toggling and countdown sync implemented.

### 🚀 NEXT SESSION / START HERE 🚀
- **Authentication migration and core lobby flow are complete:** `20260907000002_fix_1v1_rpc_jwt_claims.sql` has been applied and the logged-in/guest lobby, Ready flow, and synchronized countdown were manually verified.
- **Fix next, in this order:** (1) guest/registered matchmaking identity rules, (2) persistent username/profile metadata and registered display names, (3) `/1v1` UI authentication state so logged-in users never receive guest wording.
- **Manually verify all three fixes** after implementation, including refresh/logout/login for username persistence and both registered/anonymous 1v1 flows.
- **Do not start Prompt 5** until all three fixes are resolved and manually verified.

---

## Accomplished Steps
- Next.js 14 (App Router) manually scaffolded with TypeScript and Tailwind CSS
- Root layout configured with Inter font (Google Fonts), SEO metadata, and OpenGraph tags
- Global CSS design system established (dark theme, CSS variables, glassmorphism utilities, animations)
- Fixed `postcss.config.mjs` and `tailwind.config.ts` — ES module `export default` syntax
- Added `ogl` (v1.0.9) — WebGL renderer for the Lightfall animation
- Created `src/components/AnimatedBackground.tsx` — Lightfall WebGL shader (`"use client"`)
- **App rebranded from TypeMaster → KeyFury**
- Added `react-icons` (v5.3.0) — replaces all emoji usage with professional icons
- Created `src/components/NavBar.tsx` — floating centered black glassmorphism pill navbar with: KeyFury logo (MdKeyboardAlt), Practice, Match (dropdown: 1v1 / 2v2), Friends, Leaderboard, Log In
- **Homepage purge:** removed hero headline, badge, subtitle, stats row (50K+, 2M+, 230), and game mode cards (1v1 / TDM)
- **New Action Center:** minimal `"Enter the Arena"` heading + two CTA buttons (Log In, Create Room – No Login) centered on page
- `globals.css` updated with dropdown animation and safelisted hover background utilities
- **Assets moved:** `wallpapers/` → `public/wallpapers/` for zero-config static serving via Next.js
- **New routes scaffolded:**
  - `src/app/1v1/page.tsx` — 1v1 Arena with static `1v1_page.jpg` background
  - `src/app/2v2/page.tsx` — 2v2 Team with static `2v2_page.jpg` background
  - `src/app/login/page.tsx` — Login page with `login_page.jpg` + Google/GitHub OAuth UI + email form
- **Routing wired:** all NavBar `<a>` tags replaced with Next.js `<Link>` — 1v1→`/1v1`, 2v2→`/2v2`, Log In→`/login`; homepage Login CTA converted to `<Link href="/login">`
- **New wallpapers added** to `public/wallpapers/`: `leaderboard_page.jpeg`, `practice_page.jpeg`, `Friends_page.jpg`
- **Final 3 routes scaffolded (pure static backgrounds, no UI):**
  - `src/app/leaderboard/page.tsx` — full-screen `leaderboard_page.jpeg`
  - `src/app/practice/page.tsx` — full-screen `practice_page.jpeg`
  - `src/app/friends/page.tsx` — full-screen `Friends_page.jpg`
- **All core navigation now fully wired** — Practice→`/practice`, Friends→`/friends`, Leaderboard→`/leaderboard`
- **Practice typing system complete & hyper-optimized** — full single-player typing engine at `/practice`:
  - `components/typing/typingUtils.ts` — passage fetch/parse (`public/passages/passages.txt`), WPM/accuracy/progress utils, `TypingSnapshot` type
  - `components/typing/useTypingEngine.ts` — Core typing hook leveraging a **Pub/Sub Store Architecture**. Eliminates React re-renders for high-frequency keystrokes and 300ms timers, providing true O(1) performance updates via mutable refs.
  - `components/typing/TypingTextRenderer.tsx` — Flat char renderer. Individual `<CharSpan>` components autonomously manage their own state via store subscriptions, eliminating layout thrashing and parent re-renders. Virtual scroll managed safely via deferred `requestAnimationFrame`.
  - `components/typing/LiveStatsBoard.tsx` — Independent live stats component subscribing directly to the typing store.
  - `components/typing/PracticeEngine.tsx` — Smart orchestrator: loads passages, manages Timed (60s) and Passage modes, handles keyboard events, renders result screen.
  - `app/practice/page.tsx` — updated: wallpaper bg + dark overlay + centered card hosting PracticeEngine.
- **Supabase Foundation Initialised:**
  - Installed `@supabase/supabase-js` and `@supabase/ssr`.
  - Configured environment variables in `.env.local` (`NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`).
  - Implemented reusable SSR-compliant clients at `src/lib/supabase/client.ts` and `src/lib/supabase/server.ts`.
  - Configured request-level session handling in `src/middleware.ts`.
  - **Email/Password Authentication & Profile Implemented:**
    - `src/app/login/page.tsx` rewritten to handle pure Supabase email/password flow (Login & Signup modes). OAuth buttons removed.
    - `src/app/profile/page.tsx` and `ProfileForm.tsx` created. Profile requires authentication, displays immutable Supabase User ID, and allows setting a username (stored in Supabase Auth user metadata).
    - `src/components/NavBar.tsx` updated to track global auth state, replacing "Log In" with Profile and Logout buttons.
    - `src/middleware.ts` updated to specifically protect `/profile` and redirect authenticated users away from `/login`.
  - **1v1 Match Foundation:**
    - Persistent database structure designed for host/join lobbys using 4-digit room codes.
    - Supports both authenticated users and guests safely.
    - Implemented strict PostgreSQL validation constraints, circular foreign key for winner, and RLS.
  - **1v1 Lobby & Realtime Architecture (Prompt 4):**
    - Fully implemented the Create / Join Room flow in `/1v1` using `signInAnonymously()` for seamless guest support.
    - Synchronized `/1v1/lobby/[id]` leveraging Supabase Realtime (Presence & Broadcast) with `private: true` restrictions.
    - Database transitions securely handled by `SECURITY DEFINER` RPCs to enforce atomic room generation, joins, and ready states without exposing generic RLS policies.
    - Implemented Realtime Authorization RLS on `realtime.messages`.
    - Added comprehensive disconnect logic, hearbeats, reconciliation workflows, and robust UI cleanup.
  - **Prompt 4 Auth Repair & Verification:**
    - Applied `20260907000002_fix_1v1_rpc_jwt_claims.sql`, replacing direct legacy JWT-setting reads in deployed RPCs with `auth.uid()` and `auth.jwt()` helpers.
    - Manually verified a logged-in player and an anonymous guest joining the same lobby, synchronized Ready state, and countdown. Gameplay remains intentionally unimplemented until Prompt 5.

---

## Directory Map

```
Type_master/                          ← Project root
│
├── public/
│   └── wallpapers/               ← Static image assets served by Next.js
│       ├── 1v1_page.jpg              ← Background for the 1v1 Arena page
│       ├── 2v2_page.jpg              ← Background for the 2v2 Team page
│       ├── login_page.jpg            ← Background for the Login page
│       ├── leaderboard_page.jpeg     ← Background for the Leaderboard page
│       ├── practice_page.jpeg        ← Background for the Practice page
│       └── Friends_page.jpg          ← Background for the Friends page
│
├── src/
│   ├── app/                          ← Next.js App Router root
│   │   ├── layout.tsx                ← Root layout: font, metadata, providers
│   │   ├── page.tsx                  ← Homepage: AnimatedBackground + NavBar + Action Center
│   │   ├── globals.css               ← Global styles, tokens, dropdown animation
│   │   ├── 1v1/page.tsx              ← 1v1 Arena route — static bg, glassmorphism card
│   │   ├── 2v2/page.tsx              ← 2v2 Team route — static bg, glassmorphism card
│   │   ├── login/
│   │   │   ├── page.tsx              ← Server wrapper for login page
│   │   │   └── LoginForm.tsx         ← Client form for email/password auth
│   │   ├── leaderboard/page.tsx      ← Leaderboard route — pure static bg
│   │   ├── practice/page.tsx         ← Practice page — hosts PracticeEngine over wallpaper
│   │   ├── profile/
│   │   │   ├── page.tsx              ← Protected Profile server component
│   │   │   └── ProfileForm.tsx       ← Client form to update username in metadata
│   │   └── friends/page.tsx          ← Friends route — pure static bg
│   │
│   ├── lib/
│   │   └── supabase/
│   │       ├── client.ts             ← Browser-side Supabase client
│   │       └── server.ts             ← Server-side Supabase client (with cookie handling)
│   │
│   ├── components/
│   │   ├── AnimatedBackground.tsx    ← Lightfall WebGL shader ("use client", ogl)
│   │   ├── NavBar.tsx                ← Floating glassmorphism navbar (Next.js Link routing)
│   │   └── typing/                   ← Reusable typing engine (also powers future 1v1/2v2)
│   │       ├── typingUtils.ts        ← Passage fetch/parse, WPM/accuracy/progress math, TypingSnapshot type
│   │       ├── useTypingEngine.ts    ← Core typing hook (High-perf Pub/Sub architecture)
│   │       ├── TypingTextRenderer.tsx ← Char renderer: correct/incorrect/untyped + virtual scroll
│   │       ├── LiveStatsBoard.tsx    ← WPM, accuracy, timer, progress bar
│   │       └── PracticeEngine.tsx   ← Smart orchestrator: modes, passage load, keyboard, results
│   │
│   └── middleware.ts                 ← Supabase SSR session handling
│
├── package.json                      ← deps: next, ogl, react-icons
├── supabase/
│   └── migrations/
│       └── 20260907000002_fix_1v1_rpc_jwt_claims.sql ← Applied Prompt 4 JWT/RPC authentication repair
├── problem1.txt                      ← Authentication investigation and repair notes
├── tsconfig.json                     ← TypeScript config (strict, @/* alias)
├── next.config.mjs                   ← Next.js config
├── tailwind.config.ts                ← Tailwind content paths
├── postcss.config.mjs                ← PostCSS pipeline
├── .eslintrc.json                    ← ESLint (next/core-web-vitals)
├── .gitignore                        ← Node/Next ignore rules
├── home_wallpaper.txt                ← Lightfall animation source reference
└── PROJECT_CONTEXT.md                ← THIS FILE — AI memory bank
```

---

## Architecture Decisions
| Decision | Choice | Reason |
|---|---|---|
| Framework | Next.js 14 App Router | SSR, file-based routing, built-in optimisations |
| Language | TypeScript (strict) | Type safety for complex game state |
| Styling | Tailwind CSS + CSS custom properties | Utility-first + design tokens |
| Font | Inter (Google Fonts) | Modern, highly legible |
| Icons | react-icons v5 | No emoji — clean, scalable SVG icon set |
| Background | OGL + GLSL shader (Lightfall) | GPU-rendered WebGL animation |
| Real-time | Supabase Realtime | Native private channels, Presence, Broadcast, Webhooks |
| Auth | Supabase Auth | Email/Pass + Native Anonymous Sessions |
| Database | Supabase (PostgreSQL) | RLS, Server-side RPCs for authoritative mutations |

---

## Planned Features (Not Yet Built)
- [x] WebSocket server integration (Switched to Supabase Realtime)
- [x] 1v1 matchmaking + real-time game room lobby (Prompt 4)
- [ ] **1v1 Gameplay sync + Points (Prompt 5 - NEXT)**
- [ ] 2v2 team relay + real-time sync
- [ ] Leaderboard data + ranking system
- [x] Practice typing engine — Timed (60s) + Passage modes, full stats, O(1) rendering
- [x] Login page + Authentication Profile
- [x] 1v1 route scaffolded (`/1v1`)
- [x] 2v2 route scaffolded (`/2v2`)
- [x] Practice page scaffolded (`/practice`)
- [x] Leaderboard page scaffolded (`/leaderboard`)
- [x] Friends page scaffolded (`/friends`)
- [x] All navbar links wired with Next.js `<Link>` routing
- [x] User profile + stats dashboard (Initial)
- [x] Lobby / waiting room UI
- [x] Functional auth (Supabase Auth replaces NextAuth)

---

🆕 **Prompt 8 — Forfeit RPC error, countdown/presence synchronisation, Create Room loader**
*Status legend: Implemented locally ✅ · Applied to Supabase ❌ NOT verified (user must run manually) · Browser-tested ❌ not yet.*

1. **Forfeit "function public.forfeit_match(p_match_id) not found in the schema cache" (PGRST202).**
   - Frontend call (`supabase.rpc('forfeit_match', { p_match_id })`) and the SQL signature `forfeit_match(p_match_id UUID)` in migration `20260907000010` match exactly; grants are present. The error was a *deployment* problem: migration 010 had not been applied (or PostgREST's schema cache had not reloaded). A later screenshot shows the function resolving (new, different error), i.e. 010 was applied afterwards by the user.
   - **No client change was needed for the lookup.** Migration `20260907000011_forfeit_during_countdown.sql` (new) ends with `NOTIFY pgrst, 'reload schema'` as the safe cache refresh.
   - **Second defect found from the screenshots:** forfeiting/leaving during the 5s pre-start countdown. `leave_1v1_room` reset the DB to `waiting`; the other client had already moved to the arena by its own clock and then got "Match is not in progress. Current status: waiting". Fix: `forfeit_match` now also accepts status `countdown` (no `started_at` gate), and in the lobby the header button during `countdown` is **Forfeit** (calls `forfeit_match`) instead of a silent Leave, so the opponent wins immediately. Winner/points logic is unchanged (central finalizer from migration 010, registered-vs-registered only, `UNIQUE(match_id, reason)`).
2. **Countdown only on one screen / "Disconnected" shown for a connected opponent — root cause (code analysis; not reproduced at runtime):** in `lobby/[id]/page.tsx` the Realtime channel `useEffect` depended on the `user` *object*. `onAuthStateChange` replaces that object on tab focus / token refresh, so the private channel was torn down and re-created mid-lobby/mid-match. During the gap Broadcasts (ready toggled, status change) were missed and Presence flipped the player to "Disconnected" (same presence key, leave/join race). Additionally `MatchArena` received `channelRef.current` (not state, so stale after a rebuild), its broadcast listener depended on `opponentInfo` (new object every render) and was never removed, and `match_status_changed` payloads were trusted blindly, so a missed event left a client stuck with no recovery path.
   - **Fix (client only, no DB change):** channel + heartbeat effects keyed on `user.id`; channel exposed as state and children mount only once SUBSCRIBED; on SUBSCRIBED the lobby reconciles from the DB; broadcasts are now only *hints* that trigger a re-read of the authoritative `matches`/`match_players` rows; a 2s (lobby/countdown) / 3s (active) poll re-reads the same rows as a fallback until the match is completed/cancelled; `mergeMatch()` makes updates idempotent (same status + same `started_at` → no state change, so the countdown/typing never resets; local `active` is never regressed to DB `countdown`; completed/cancelled are terminal). The server remains the only countdown authority (`started_at` from `set_player_ready`).
   - "Connected" now = Presence **or** a server heartbeat that changed within 12s (clock-skew-free), so a re-created channel no longer shows a live opponent as Disconnected. MatchArena's opponent-stats listener is registered once per channel via a ref.
3. **Create Room loading screen:** `src/components/CreateRoomLoader.tsx` (supplied SVG loader; styles in `globals.css` under `.kf-room-loader`, plain CSS, no new dependency) rendered by `src/app/1v1/page.tsx`. `creating` is set immediately on click (duplicate clicks ignored), stays up through guest sign-in + `create_1v1_room` + navigation (page unmounts), is cleared on failure so the error is visible, and has a 20s safety ceiling. Join Room and the homepage loader are untouched.
- **Migrations:** `20260907000011_forfeit_during_countdown.sql` must be run manually in the SQL Editor (replaces `forfeit_match` only; also reloads the PostgREST schema cache). It requires 010 to be applied first. Deployment status: NOT verified.
- **Known limitations / still open:** points-farming by two colluding registered accounts is possible by design (fixed 20 pts per forfeit; consider rate limits later); the security-hardening migration (direct INSERT policies, `set_match_active` participant check, WPM caps) is still pending; the root cause of the desync is inferred from code and screenshots, so it needs the browser tests below.

🧪 **Automated browser test run (Claude, 2026-10-14, local dev server + the real Supabase project; two guest sessions via `localhost:3000` and `127.0.0.1:3000`):**
- **Observed PASS:** homepage loader → wallpaper (no stuck overlay); Create Room loader → lobby; guest-vs-guest join, both shown *Connected* in lobby and live match; synchronized countdown (same number on both within ~30ms); live opponent WPM/progress sync; normal timer-expiry result **no longer DRAW** (6.00 vs 0.00, winner consistent on both screens → migration 009 confirmed live); immediate forfeit mid-match (winner "Guest forfeited the match" / loser "You forfeited"); forfeit during the 5s countdown succeeded (migration 011 confirmed live); formula explainer renders; rematch request popup, Decline (requester notified, original result unchanged), re-request after decline, Accept (both auto-moved to a new match id/room code, still Connected); no "+20" notice in guest-vs-guest forfeits (correct).
- **NOT tested:** registered-vs-registered +20 points (needs two real accounts; no credentials entered), disconnected recipient/expiry, refresh while pending, simultaneous rematch requests, real tab-focus alt-tabbing, Create Room failure path, mixed logged-in/guest.

---

🆕 **Prompt 9 — Action-level loader on homepage/navbar links, Player ID, rematch exit handling**
*Status: Implemented locally ✅ · Migration 012 applied to Supabase ❌ NOT verified (run manually) · Browser-tested ❌ not yet (loader part needs no migration).*

1. **Action loader reuse (no new loader):** `CreateRoomLoader` now takes an optional `message` (default "Creating your room…", so `/1v1` is unchanged). New client component `src/components/LoaderLink.tsx` wraps `next/link`: on a plain left-click it shows that same loader (through a portal, because the navbar's backdrop-filter would clip a fixed overlay) while `router.push` runs. Guards: repeat clicks ignored while pending; overlay appears only after 150ms (no flash on instant transitions); cleared on unmount, on `pageshow` (bfcache restore) and after a 10s ceiling; modified clicks (ctrl/cmd/shift/middle) behave normally. Used only for the homepage primary button (href `/1v1`, message "Opening 1v1 Arena…") and the navbar **Practice** link ("Loading Practice…"). The homepage's own wallpaper loader (`HomeLoader`) is untouched and not shown for these navigations. No room is created on the homepage.
2. **Homepage button label** is now "Create Room or Join Room" (navigation unchanged; the `/1v1` page keeps its own Create Room loader).
3. **Profile Player ID:** the Profile page no longer shows the Auth UUID; it shows a persisted 4-digit **Player ID** from `public.player_codes` via `get_or_create_player_code()` (registered users only, `UNIQUE(code)`, collision/concurrency-safe loop, no client access to the table). Shows "Unavailable" if the migration is not applied. The UUID remains the only internal identity. Limit: 10,000 possible IDs.
4. **Rematch exit handling (migration `20260907000012_results_exit_and_player_code.sql`):** new `match_players.left_results_at` + RPC `leave_results_screen(match)` (explicit Exit only; idempotent; authorised participant; records the exit, cancels any pending request; never touches the match, metrics, winner or `point_transactions`). One internal rule `rematch_unavailable_reason()` is applied by `request_rematch`, `respond_rematch` (accept) and `get_rematch_state`: unavailable if either player left Results (`you_left`/`opponent_left`), the opponent left the match, or the opponent's heartbeat has been silent for 30s (`opponent_disconnected` — an expiry policy, nothing recorded, recovers on reconnect). `get_rematch_state` now returns `available` / `unavailable_reason`; the Results screen disables Play Again and shows the reason, a requester whose pending request was cancelled sees "Rematch cancelled: …", and a refresh re-reads the DB so it cannot restore an unavailable rematch. Broadcast `rematch_updated` stays a fast hint; the 2.5s poll is the authoritative fallback. An already-accepted rematch stays reachable.
- **Manual step:** run `supabase/migrations/20260907000012_results_exit_and_player_code.sql` in the SQL Editor (needs 010 and 011 applied). Closing the browser tab/using the back button is not an "explicit exit"; it is covered by the 30s heartbeat policy.

🧪 **Browser test run 2 (Claude, 2026-10-14; two registered test accounts logged in by the user, isolated origins localhost / 127.0.0.1 / [::1]; migrations 009–012 confirmed live by behaviour):**
- **PASS — Player ID:** 4 digits, no UUID shown, persisted across reload (7267 / 1681, distinct). *Not tested:* logout → login persistence (would need entering a password).
- **PASS — registered vs registered forfeit:** winner sees "+20 points … because your opponent forfeited"; forfeiter sees none; still exactly one award after refresh.
- **PASS — logged-in vs guest forfeit:** winner declared, **no** +20 notice.
- **PASS — rematch exit:** both on Results → Play Again enabled for both; requester pending + other player Exit → request cancelled, requester sees "Rematch cancelled: Your opponent left the results screen…", Play Again disabled; refresh keeps it disabled; the leaver re-opening Results sees "You left this results screen…"; original result and the single +20 unchanged.
- **PASS — loaders (logged in):** homepage "Create Room or Join Room" → "Opening 1v1 Arena…" loader, double-click safe, no stale overlay; navbar Practice → "Loading Practice…", Practice usable.
- **Not tested:** direct RPC call to prove the server rejects a new rematch after exit (UI is disabled; rule is server-side), disconnected-recipient 30s heartbeat policy, simultaneous rematch requests.

---

🆕 **Prompt 10 — Easy/Hard difficulty, Space-jumps-to-next-word, Profile loader**
*Status: Implemented locally ✅ · Migration 013 applied to Supabase ❌ NOT verified (run manually) · Browser-tested ❌ not yet.*

1. **Difficulty (Practice + 1v1).**
   - **Easy** = lowercase random words from `public/datasets/wordfreq-en-25000-log.json` (structure verified: JSON array of `[word, log10_frequency]`, 25,000 entries, most frequent first). `src/components/typing/textSources.ts` keeps the 2,000 most common purely alphabetic words (abbreviations/numerals/contractions/web noise/explicit words removed), weights by frequency^0.3 with integer weights, and generates ~1,500 characters (300 for Practice "Passage" mode), single spaces, no capitals/punctuation, no immediate repeats. Attribution + CC BY-SA 4.0 note: `public/datasets/README-wordfreq-en-25000.md` and a credit line in the Practice UI (Easy). `/datasets` was added to the middleware matcher exclusion.
   - **Hard** = the existing paragraphs, unchanged. Practice picks a random passage and never the same one twice in a row; 1v1 picks server-side.
   - **1v1 text sharing (database-backed):** new `matches.difficulty` and `matches.text_seed`. Easy stores a server-chosen 31-bit seed and every client regenerates the identical text with a deterministic integer PRNG (mulberry32 + integer cumulative weights); Hard stores the `PASSAGE 01`–`PASSAGE 10` key (random, avoiding the creator's previous room's passage). Rematches inherit difficulty and get a fresh seed / a different passage (`create_rematch_match` replaced).
   - **Create/Join:** `/1v1` has an Easy/Hard selector; Create uses new RPC `create_1v1_room_v2` (falls back to the old RPC for Hard if 013 isn't applied; Easy then shows an explicit "apply migration 013" error). Joining first calls `get_room_difficulty(room_code)` (waiting rooms only, returns difficulty only); if it differs from the selection the player sees "Room NNNN uses X" and must confirm. The lobby shows the room's difficulty badge. The joiner never changes the room's text.
2. **Space behaviour (`useTypingEngine`, both modes, Practice + 1v1):** Space mid-word marks the rest of that word as incorrect (added to `totalTyped`, not to `correctChars`, so accuracy drops and WPM gets no credit), counts the space as correct, and moves the cursor to the first character of the next word. Space at the start of a word (leading / extra space) is ignored, so it can never skip a word; Space in the last word is ignored. Backspace still works across it. Engine architecture/pub-sub untouched.
3. **Loaders:** Profile link in the navbar now uses `LoaderLink` ("Loading Profile…"). `LoaderLink`'s 10s ceiling now shows a visible "page is taking too long" notice instead of silently hiding a stalled navigation. (Homepage button, Practice link, Player ID and rematch-exit handling were already implemented in Prompt 9 / migration 012.)
- **Matching rule NOT changed:** the prompt says "registered users cannot match guests", but the current (and earlier-requested) behaviour allows all four combinations and the user previously asked to keep them. Nothing in the code enforces such a rule; this was flagged to the user rather than implemented.
- **Manual step:** run `supabase/migrations/20260907000013_match_difficulty.sql` (needs 010–012).

---

🎨 **Typing-screen design (Prompt 11):** all typing screens (Practice, live 1v1 arena; Easy and Hard) use a solid charcoal background `#323437` with no wallpaper/overlay/blur/glow: large 1.65rem mono text on 3.2rem lines (3 visible lines), a yellow caret bar on the active character (`inset box-shadow`, no layout shift), muted `#646669` untyped / `#d1d0c5` correct / `#ca4754` incorrect, flat `#2c2e31` stat panels, yellow accent. Changed: `app/practice/page.tsx`, `TypingTextRenderer.tsx`, `LiveStatsBoard.tsx`, `OpponentStatsBoard.tsx`, `MatchArena.tsx`, live-match branch of `lobby/[id]/page.tsx`. Homepage, lobby/waiting room, countdown overlay and Results screens are unchanged. Easy word weighting was retuned to frequency^0.3 for more natural variety.

🧪 **Browser test run 3 (Claude, 2026-10-14; migrations 009–013 live; two registered test accounts):**
- **PASS:** Practice Hard (capitals/punctuation kept, 12× "New" with no immediate repeat) and Easy (lowercase, no punctuation, single spaces, ~260 words, ~213 unique, charcoal bg); Space mid-word jumps to next word with skipped letters red and accuracy 50% (4 correct / 8 counted), extra/leading Space ignored; 1v1 Easy and Hard rooms (new RPC): both players got byte-identical text (same hash / head), difficulty badge in lobby; mismatch notice ("Room 8345 uses Easy… You selected Hard…") with explicit "Join this room"; no prompt when difficulties match; Space skip + live opponent stats sync in 1v1 (ACC 30% both sides); normal result 0.30 vs 0.00 consistent; rematch inherits Easy with a fresh sequence; +20 on forfeit again; homepage wallpaper canvas intact; navbar Profile loader ("Loading Profile…").
- **Not tested:** Easy text generation across different browsers/engines (determinism relies on integer PRNG + integer weights; only Chromium tested), mobile layout, sustained 300 WPM typing.

---

📌 **Session handover (2026-10-14):** a concise handover for the next Claude Code session is in `NEXT_SESSION_HANDOFF.md` (project root, next to this file): current status, the next task (security-hardening migration 014), the deferred roadmap (Leaderboard / Friends / 2v2 — not to be started until requested) and manual requirements. Read it together with this file before editing. All requested items up to the typing-screen design are implemented locally; migrations 000–013 are reported applied by the user.

---

🆕 **Prompt 12 — Friends page, friends-only Leaderboard, navigation loaders (2026-10-15)**
*Status: Implemented locally ✅ · Migration 015 applied to Supabase ❌ NOT verified (run manually) · Browser-tested ❌ not yet.*
- **Migration `20260907000015_friends_leaderboard.sql`** (numbered 015; 014 stays reserved for security hardening). New `friendships` table (one row per unordered pair via a LEAST/GREATEST unique index, no self-friendship, no client grants/policies) and SECURITY DEFINER RPCs, all requiring a registered non-anonymous caller: `friends_search(code)`, `friends_send_request(code)` (advisory-locked; a request to someone who already asked you auto-accepts), `friends_respond(id, accept)` (addressee only), `friends_cancel(id)`, `friends_remove(id)`, `friends_overview()`, `friends_leaderboard()`. Reuses `player_codes` (Player ID) and reads `point_transactions` only; never writes points. Clients only ever see Player ID + username (no UUIDs/emails).
- **Friends** (`src/app/friends/page.tsx` + `FriendsClient.tsx`): search by 4-digit ID, add, incoming accept/decline, outgoing cancel, friends list with remove. Registered users only (guests are redirected to /login). The page calls `get_or_create_player_code` so the viewer is always findable.
- **Leaderboard** (`src/app/leaderboard/page.tsx` + `LeaderboardClient.tsx`): caller + accepted friends only, ranked by ledger point total; tie-break = Player ID ascending (deterministic, ranks are distinct). Rank = row position.
- **Loaders:** navbar Match → 1v1 Duel ("Opening 1v1 Duel…"), Friends ("Loading Friends…") and Leaderboard ("Loading Leaderboard…") use the existing `LoaderLink`/`CreateRoomLoader`. The Match dropdown panel is now kept mounted but `hidden` when closed so the loader is not unmounted by closing the menu. 2v2 link and homepage loader untouched.
- **Manual step:** run migration 015 in the SQL Editor (needs 010 and 012).

---

🆕 **Prompt 13 — Homepage buttons, Profile/Home UI fixes, multitype rebrand (2026-10-15)**
- User-facing brand is now **multitype** (lowercase): page titles, navbar brand, Login/Practice headings, Profile text, homepage loader (9 letters) and metadata. Internal identifiers (`keyfury:wallpaper-ready`, folder/project names, DB objects) are intentionally unchanged.
- Navbar brand = `HoverBorderGradient` (`src/components/ui/hover-border-gradient.tsx`, plain React/CSS re-implementation of the Aceternity component, no framer-motion). Its supplied `dark:` classes rely on `darkMode: 'class'` in `tailwind.config.ts` and `class="dark"` on `<html>` (no other `dark:` utilities exist).
- Homepage navbar (only used on `/`) slightly larger; homepage buttons use `SpecularButton` (`src/components/SpecularButton.tsx`, `HomeCreateRoomButton`, `HomeLoginButton`; `LoaderLink` got an optional `renderTrigger`). Heading uses Caveat + purple→coral gradient.
- Shared `SiteFooter` (tagline, © 2026 multitype, hardcoded Version 1.0, LinkedIn/GitHub) on Home, Profile, Friends, Leaderboard only.
- Profile: Back-to-Home button, wallpaper `/wallpapers/profile.jpg`. Victory graffiti overlay (2s, click-through) replaces the green popup in `MatchResults`.

---

🆕 **Prompt 14 — 2v2 and 1v2 team battles (2026-10-15)**
*Status: implemented ✅ · migration `20260907000016_team_battles.sql` applied by the user in the SQL Editor (no errors reported) · browser-tested against the real Supabase project (see below).*
- **Design:** a separate team domain so 1v1 is untouched (no 1v1 table/RPC/policy changed). Tables `team_matches`, `team_match_players`, `team_swap_requests` (RLS on, no policies/grants — all access through SECURITY DEFINER RPCs with `search_path=''`). RPCs: `team_create_room`, `team_join_room` (also reconnect), `team_get_state` (participants only; runs lazy maintenance), `team_heartbeat`, `team_set_ready`, `team_request_swap`, `team_respond_swap`, `team_cancel_swap`, `team_leave`, `team_forfeit`, `team_submit_result`, `team_rematch`; helper `is_team_participant` + Realtime policies for topic `team:<uuid>`.
- **Rules:** seats 2v2 = A1 A2 B1 B2, 1v2 = A1 (solo) B1 B2; rooms are all-registered or all-guest (host decides); one active team room per player; start only when roster is full, everyone ready, no pending swap; server sets `started_at = now()+5s`; swaps are consent-based (target accepts/declines, atomic exchange, both players' ready reset, only while waiting, 60 s expiry, cancelled on leave); individual score = round(WPM×ACC/100, 2), team score = average, higher wins, equal after rounding = draw; forfeit (or 30 s heartbeat loss in a match) makes the team forfeit; missing results 20 s after the round are scored 0; lobby players with no heartbeat for 20 s are dropped; rematch = first original participant creates one new room (same mode/difficulty, fresh text), others join it with the same RPC, left-results players are ineligible.
- **Points:** team modes award NO points (documented policy decision; ordinary-win rewards and point-farming rules are still undefined).
- **UI:** `/2v2` (mode + difficulty + create/join; invite link `/2v2?code=NNNN`), `/2v2/lobby/[id]` (`src/components/team/*`: lobby, arena, results — no celebration animation).
- **Known limitations:** background/hidden browser tabs are throttled and can miss heartbeats (20 s lobby timeout); no password/guest name customisation; guests are all named "Guest"; disconnect-timeout during a live match was not browser-tested.

---

🆕 **Prompt 15 — 1v1 page polish, Match sidebar group, DiceBear avatars (2026-10-15)**
- `/1v1`: wallpaper `1v1_v2.png` (falls back to `1v1_new.png` — `1v1_v2.png` was not in the project), "ONE VS ONE" subtitle removed, selected difficulty = solid white. Sidebar (`AppSidebar`) now has an expandable **Match** group (1v1, 2v2) and is also on `/1v1`, `/2v2` and the team lobby/results (not on typing arenas).
- Avatars: DiceBear `https://api.dicebear.com/10.x/<style>/svg?seed=…`; style list fetched from `GET https://api.dicebear.com/10.x` (61 styles) with a bundled fallback; licences/attribution in `src/lib/avatar.ts` and the Profile "credits" panel. Choice stored in Auth `user_metadata` (`avatar_style`, `avatar_seed`) — no new table. Migration `20260907000017_avatars.sql` (applied by the user) extends `friends_search/overview/leaderboard`, `_team_state_json` and adds `get_match_avatars` so others' avatars are visible. Shared `Avatar` component; default avatar = `notionists-neutral` seeded by display name (guests, unset users). Uploads are not supported.


---

🆕 **Prompt 16 — latest UI/avatar state, footer, login and profile touches (2026-10-15)** *(supersedes any older status above)*
- **Done this round:** `/1v1` polish (wallpaper `1v1_v2.png` with `1v1_new.png` fallback, subtitle removed, white selected difficulty); left sidebar with expandable Match group (1v1 / 2v2); DiceBear avatar customization (migration 017 applied by the user; Auth `user_metadata` storage; six requested styles listed first; homepage top-left brand button and top-right account block with avatar + Log out); footer line "Typed into existence by Paul" (footer also added to the login/sign-up page); login/sign-up wallpaper `login_signup.jpg`; Log out button on the Profile page.
- **Latest avatar-display fix:** the local player's own avatar now appears in the typing screens — `MatchArena.tsx` (new `me` prop, passed from `1v1/lobby/[id]/page.tsx`) and `TeamArena.tsx` (new `meInfo` prop, passed from `TeamRoom.tsx`).
- **Reported avatar tests:** 1v1 (registered Test with pixelbot vs a guest) — lobby, arena and results OK, all images loaded. 2v2 (one guest browser + three scripted guest clients) — lobby, arena and results OK with default avatars. Custom avatars were seen earlier in the 2v2/1v2 lobbies and on Profile, Friends search, Leaderboard, 1v1 lobby.
- **Remaining verification gaps:** (1) 1v1 with two distinct registered accounts; (2) custom registered-user avatars during 2v2 gameplay and results. Also untested: live-match disconnect timeout in team battles, four real browsers in one 2v2, mobile layout.
- **Next:** security-hardening migration (next free number after 017); see `NEXT_SESSION_HANDOFF.md` section 3.

- **Final touches (2026-10-15):** footer now also links to the portfolio (https://abhinabapaul.vercel.app/) on every page with a footer; login/sign-up page purple accents replaced with charcoal/ash/white.


---

🔒 **Prompt 17 — Security hardening and point-farming prevention (migration 018)**
*Status: implemented locally ✅ · applied to Supabase ❌ NOT verified (run manually) · browser-tested ❌ not yet. The remote DB was not inspected; the migration is idempotent and derived from the migration files.*

**Findings and fixes (all in `20260907000018_security_hardening.sql`)**
1. Migration 000 INSERT policies on `matches`/`match_players` (and default table grants) allowed direct client writes -> all non-SELECT policies dropped dynamically; `anon`/`authenticated` keep SELECT only (existing SELECT policies unchanged). All writes already go through SECURITY DEFINER RPCs.
2. Many RPCs were revoked only `FROM PUBLIC`, so `anon` kept EXECUTE -> a final DO block revokes `PUBLIC, anon` and grants `authenticated` for an explicit client-RPC whitelist, and revokes everything else in `public` (internal helpers/triggers) from API roles; `ALTER DEFAULT PRIVILEGES` stops future functions being public by default. **Future migrations must `GRANT EXECUTE ... TO authenticated` explicitly.**
3. `set_match_active`: active-participant check; early-activation window 5 s -> 2 s (all code paths tolerate 'countdown' anyway).
4. `set_player_ready`: once status is 'countdown' it returns the current state unchanged (previously re-ready reset `started_at`, un-ready cancelled the start).
5. `join_1v1_room`: lookup restricted to waiting/ready/countdown/active (same set as the unique room-code index), 4-digit validation. Previously a finished room with the same code could shadow a live one.
6. `submit_match_results`: WPM <= 350, "progress = 100" not before 20 s (shortest passage ~590 chars), submissions after duration + 30 s trigger `_mt_resolve_overdue` (players without a result get a 0 result, match finalised) — a player can no longer stall a match; `cleanup_stale_players` also resolves overdue matches and the lobby page nudges it. Final Score rule and winner logic unchanged. Idempotent single write per player kept.
7. Team: `team_submit_result` now uses the same WPM cap (was 400) and a 20 s minimum for early full-passage finish (was 5 s). No other team change; **team modes still award no points**.
8. Room-code hygiene: AFTER INSERT triggers cancel the host's earlier unstarted lobbies, lobbies with no heartbeat for 2 min, and matches stuck 'active' 10 min (1v1 and team) so codes cannot be squatted/exhausted by abandoned rooms.
9. Audit log: private `security_events` (no client access) records withheld rewards and overdue zero-scores.

**Point-farming rules (1v1 forfeit reward only)** — enforced inside `finalize_match_if_ready` via `_mt_award_forfeit_points`, on the completing transition only: both players registered, non-anonymous; forfeit >= 15 s after the start; no rewarded forfeit between the same two accounts (either direction) in 24 h; winner has < 5 rewarded forfeits in 24 h; advisory locks per account make the checks race-free; `UNIQUE(match_id, reason)` still guarantees one reward per match; `point_transactions.counterpart_user_id` added (backfilled). Withheld rewards are logged and the UI simply shows no "+20". Tunables: `public._mt_cfg()`.

**Remaining limitations (not resolved)**
- Client-reported WPM/accuracy are still trusted within the caps: a modified client can claim up to 350 WPM at 100% accuracy and beat an honest opponent. Real prevention needs server-side keystroke/text verification or replay validation (large change, not done).
- One person with many registered accounts is only rate-limited (pair cooldown + 5/day per winner), not prevented; email verification (deferred by request) and device/IP signals would be needed. Guests earn nothing.
- Presence/Broadcast messages (opponent live stats) can be forged by a participant; they are display-only and never affect results.
- `cleanup_stale_players` lets either participant mark an opponent whose heartbeat is >15 s old as left (background-tab throttling can trigger it); pre-existing behaviour.
- No per-user rate limiting of RPC calls / room creation beyond the hygiene triggers; `security_events` is not surfaced anywhere.
- Team rooms still allow one person to fill a guest-only room with several guest sessions (harmless: no rewards).
- The effective remote policies/grants were not read from the live DB; after applying 018 verify with `select * from pg_policies where tablename in ('matches','match_players')` and `\df+` / `information_schema.routine_privileges`.
- Client change: `src/app/1v1/lobby/[id]/page.tsx` has one new effect (overdue nudge).


---

🆕 **Prompt 18 — Practice result graph, focus mode, smooth caret, lobby/loader tweaks (2026-10-15)**
*Status: implemented locally ✅ · browser-tested ❌ not yet (no npm/build/lint was run). No database change.*
- **Practice results** (`PracticeResults.tsx`, `practiceStats.ts`, wired in `PracticeEngine.tsx`): Monkeytype-style screen - large wpm / acc, an SVG per-second chart (WPM solid, raw dashed, burst grey, red x error markers on a right-hand Errors axis, hover tooltip with errors / wpm / raw / burst, clickable legend to hide raw / burst / errors) and a stats row (test type, raw, characters correct/incorrect, consistency, time). Data comes from a keystroke log that `PracticeEngine` records by diffing `getSnapshot()` around each `onKey` call - `useTypingEngine` itself is untouched. Raw = all typed chars/5 per minute; burst = chars typed in that second as WPM; consistency = 100*(1-tanh(cov+cov^3/3+cov^5/5)) over the per-second burst values. Final WPM/accuracy use the engine formulas (`calcWpm`, `calcAccuracy`) frozen at the finish moment (the old screen re-read live stats on every render). No chart library was added.
- **Focus mode (Practice only):** the live stats board was removed; while `phase === running` only the timer (countdown in 60s mode, elapsed seconds in Passage mode) and the text are visible. Difficulty/mode/hint rows fade out and, through a `data-practice-typing` body attribute, so do the sidebar, Home link and heading (`.practice-chrome` CSS in `practice/page.tsx`); moving the mouse brings them back until the next key. 1v1 and 2v2 arenas are unchanged.
- **Smooth caret (Practice only):** `TypingTextRenderer` has an opt-in `smoothCaret` prop - one absolutely positioned bar that glides (CSS transform transition) between characters and across line wraps. Default (1v1 / 2v2) rendering is unchanged.
- **Other UI:** Practice heading is now lowercase "multitype · practice". Homepage navbar Match -> 2v2 now shows the action loader ("Opening Team Battle..."); the homepage Log In button intentionally still has no loader. 1v1 lobby: Leave Room / Forfeit button moved top-left, room code / status / difficulty badge top-right. 2v2 lobby: Leave room / Forfeit moved from the bottom action row to a fixed top-left button (right of the sidebar).
- **Notes:** the demo video could not be viewed by the assistant (no video tooling), the screenshots and the written description were used. "extra / missed" character counts are not shown because the engine never allows over-typing; incorrect includes letters skipped by a mid-word Space.

- **Follow-ups (2026-10-15):** favicon = `public/wallpapers/keyboard.png` (`metadata.icons` in `layout.tsx`); every tab title is now just "multitype" (OpenGraph title unchanged). Fixed a hydration error caused by quotes inside the inline `<style>` of `practice/page.tsx` (selector is now `body[data-practice-typing=true]`). Practice result stat values no longer wrap at narrow widths.
- **Browser test run 4 (Claude, 2026-10-15; migration 018 applied by the user; 3 registered accounts in isolated origins, a 4th session was a guest):** PASS - Practice focus mode / smooth caret / graph + tooltip + numbers consistent; 1v1 create/join/difficulty-mismatch/ready/countdown/play/results/rematch; Leave button top-left; forfeit at ~7 s = no +20, forfeit at ~30 s = +20, same pair again = no +20 (cooldown); 2v2 lobby (join, swap, 3/4 ready does not start, leave resets readiness and reassigns host, registered-only room rejects a guest); 1v2 full match with correct team averages identical on all screens, rematch with seats kept. NOT tested: direct RPC tampering (browser blocked token access), the 90 s overdue nudge, a real 4-player 2v2 game, disconnect timeouts. Observed: the countdown number can start above 5 because it is computed from the client clock vs the server `started_at` (clock-skew issue, not fixed).

- **Countdown clock skew fix (migration 019, 2026-10-15):** new `get_server_time()` RPC (authenticated only; 018 made new functions private by default so it grants explicitly). `src/lib/serverClock.ts` samples 4 round trips, keeps the lowest-latency one and stores `offset = serverTime - localTime`; the 1v1 lobby syncs on mount and every 60 s, and the countdown, the overdue nudge and `MatchArena` start/timer now use `serverTimeToLocalMs(started_at)`. Team battles already used `server_now` and are unchanged. If 019 is not applied the offset stays 0 (old behaviour). **Manual step:** run 019 in the SQL Editor. Not browser-tested yet; verify the countdown starts at 5 on every screen.

- **Selectable round length 30 / 60 / 90 / 120 s (migration 020, 2026-10-15):** Practice (timed buttons 30s-120s + Passage), 1v1 (`/1v1` selector, `create_1v1_room_v2(name, difficulty, duration)`; lobby badge shows the duration; `get_room_difficulty` also returns it and the join mismatch notice covers it) and team battles (`/2v2` selector, `team_create_room(..., duration)`, lobby header shows it). Rematches inherit the duration (`create_rematch_match`, `team_rematch` replaced). CHECK constraints allow only 30/60/90/120; the old overloads were dropped. All server timing rules already read `duration_seconds`; the client now uses it (`MatchArena` prop, overdue nudge = duration + 32 s, TeamArena already did). Easy text length scales with the duration (`easyLengthFor`, 60 s keeps 1500 chars, so existing seeds are unchanged); Practice Hard at 90/120 s chains extra paragraphs, while 1v1/2v2 Hard still uses the single stored paragraph (finishing it ends the round, as before). **Manual step:** run 020 in the SQL Editor (needs 018; 019 is independent). Not browser-tested yet. Without 020 the 1v1 page shows an explicit "needs migration 020" error for non-60 s choices.
- **Open issue (019):** after "applied 019" the browser still got `404` from `rpc/get_server_time` (function not in the PostgREST schema cache), so the clock correction was inactive and the countdown still started at 8. Check with `select proname from pg_proc where proname='get_server_time';`, `select has_function_privilege('authenticated','public.get_server_time()','execute');` and run `notify pgrst, 'reload schema';`.
