# multitype — Next Session Handoff

Read this file **and** `PROJECT_CONTEXT.md` (full history, root causes, test logs) before editing anything.
Last updated: 2026-10-15. The product name is **multitype** (always lowercase); internal names such as `keyfury:wallpaper-ready` and the project folder are unchanged on purpose.

## 1. Project overview

Competitive typing web app: Practice (solo), live 1v1 duels, and 2v2 / 1v2 team battles. Stack: **Next.js 14 (App Router) + TypeScript + React 18 + Tailwind/CSS**, **Supabase** (Auth incl. anonymous guests, Postgres + RLS, `SECURITY DEFINER` RPCs, Realtime private channels / Presence / Broadcast). Project root = `Type_master/`.

| Area | Where |
|---|---|
| Pages | `src/app/` — `page.tsx` (home), `practice/`, `1v1/` + `1v1/lobby/[id]/`, `2v2/` (mode/difficulty + create/join) + `2v2/lobby/[id]/` (team lobby → arena → results), `profile/` (username, Player ID, avatar picker), `friends/`, `leaderboard/`, `login/` |
| Typing engine (don't rewrite) | `src/components/typing/` — `useTypingEngine.ts`, `TypingTextRenderer.tsx`, `LiveStatsBoard.tsx`, `PracticeEngine.tsx`, `typingUtils.ts`, `textSources.ts` |
| 1v1 UI | `src/components/1v1/` — `MatchArena.tsx`, `OpponentStatsBoard.tsx`, `MatchResults.tsx` |
| Team UI | `src/components/team/` — `TeamRoom.tsx` (state/poll/channel), `TeamLobby.tsx`, `TeamArena.tsx`, `TeamResults.tsx`, `teamTypes.ts` |
| Shared UI | `NavBar.tsx` (homepage only: top-left brand button, centred pill, top-right account block), `AppSidebar.tsx` (left sidebar with expandable Match group), `SiteFooter.tsx`, `Avatar.tsx`, `LogoutButton.tsx`, `LoaderLink.tsx` + `CreateRoomLoader.tsx` (action loaders), `HomeLoader.tsx`, `SpecularButton.tsx`, `ui/hover-border-gradient.tsx` |
| Libraries | `src/lib/supabase/{client,server}.ts`, `src/lib/avatar.ts` (DiceBear helpers), `src/middleware.ts` |
| Data | `public/passages/passages.txt`, `public/datasets/wordfreq-en-25000-log.json`, wallpapers in `public/wallpapers/` (note: plural) |

Key rules: server is authoritative for countdown (`started_at`), results, forfeits and points. Individual score = WPM × (Accuracy/100), 2 decimals; 1v1 higher score wins; team score = average of the team's individual scores. Match text = `difficulty` + `passage_key` (hard) or `text_seed` (easy, generated deterministically client-side).

## 2. Current status

**Done and browser-tested** (details and logs in `PROJECT_CONTEXT.md`):
- Auth (email/password + guests), lobby/ready/synchronized countdown, gameplay, server results, rematch, forfeits, +20 points for registered-vs-registered forfeits, Easy/Hard text, Space-skips-word, Player ID, action loaders.
- Friends (search by Player ID, requests, friends list) and private friends-only Leaderboard (migration 015).
- Team battles 2v2 / 1v2 (migration 016): consent-based swaps, ready check, server countdown, shared text, live stats, team scores, results, forfeit, rematch. **Team modes award no points** (policy decision, see context).
- UI refinements: `/1v1` page (wallpaper `1v1_v2.png` with `1v1_new.png` fallback, "ONE VS ONE" subtitle removed, selected difficulty solid white); left `AppSidebar` on Practice, Friends, Leaderboard, Profile, `/1v1`, `/2v2` and team lobby/results (never on typing arenas or the homepage), with an expandable **Match** group (1v1, 2v2); homepage NavBar redesign; shared footer (tagline, "Typed into existence by Paul", © 2026 multitype, Version 1.0, LinkedIn/GitHub, Portfolio link https://abhinabapaul.vercel.app/) on Home, Profile, Friends, Leaderboard and Login; login/sign-up wallpaper `login_signup.jpg` and no purple accents (charcoal/ash/white); Log out button on Profile.
- **DiceBear avatars** (migration 017): choice stored in Auth `user_metadata` (`avatar_style`, `avatar_seed`); full official catalogue (61 styles from `GET https://api.dicebear.com/10.x`, bundled fallback; pixelbot, planets, rings, shadows, toon-head, moods shown first); attribution panel on Profile; shared `Avatar` component with letter fallback; default `notionists-neutral` seeded by display name for guests/unset users. Shown in the homepage account block, Profile, Friends, Leaderboard, 1v1 lobby / arena (opponent panel and "Your Stats") / results, and team lobby / arena (others panel and "Your stats") / results.
- Latest avatar-display fix touched `MatchArena.tsx`, `TeamArena.tsx`, `1v1/lobby/[id]/page.tsx` and `TeamRoom.tsx` (own avatar in the typing screens).

**Avatar test results (reported):** 1v1 (registered Test with custom pixelbot avatar vs a guest): lobby, typing screen and results all showed correct avatars, all images loaded. 2v2 (1 real guest browser + 3 scripted guests): lobby, typing screen and results showed avatars (defaults). A custom registered avatar was seen earlier in the 2v2 and 1v2 lobbies.

**Remaining verification gaps:**
1. 1v1 with **two distinct registered accounts** (both test browsers were signed in as the same account, so the opponent in the avatar test was a guest).
2. **Custom registered-user avatars during 2v2 gameplay and results** (only guests with default avatars were exercised there; needs four registered accounts or a different setup).

Also untested: team-match disconnect timeout during a live match, four real browsers in one 2v2 (only one guest browser origin could reach Supabase; the others were scripted clients), mobile layout (the homepage navbar overflows very narrow viewports).

## 3. Security hardening (migration 018) — implemented locally, NOT yet applied/verified

`supabase/migrations/20260907000018_security_hardening.sql` (idempotent; written from the migration files only — the remote DB was not inspected). **Apply it in the SQL Editor, then retest** create → join → ready → play → results → rematch → forfeit once (1v1) and one 2v2 round. Details and rationale are in the migration header and `PROJECT_CONTEXT.md` (Prompt 17).

What it does: drops leftover direct INSERT/UPDATE/DELETE policies on `matches`/`match_players` and reduces table privileges to SELECT-only (RLS); audits function grants (client RPC whitelist -> `authenticated` only, everything else private, default privileges revoked for future functions); `set_match_active` participant check; `set_player_ready` cannot reset/cancel a running countdown; `join_1v1_room` looks only at live rooms; `submit_match_results` WPM cap 350 + minimum 20 s for a full-passage finish + overdue matches closed with 0 results (duration + 30 s; client nudge in the lobby page calls `cleanup_stale_players`); team `team_submit_result` gets the same limits; forfeit reward rules (see below); room-code hygiene triggers; private `security_events` audit table.

Forfeit reward rules (still +20, registered-vs-registered only, one per match): forfeit must happen >= 15 s after the start; one rewarded forfeit per account pair (either direction) per 24 h; max 5 rewarded forfeits per winner per rolling 24 h. A withheld reward never changes the winner. **Testing note:** existing test-account pairs that already earned +20 are in the 24 h pair cooldown after applying 018 — use a different pair or wait to see another +20. Limits live in `public._mt_cfg()`.

Remaining security limitations (not solvable without larger changes): see `PROJECT_CONTEXT.md` Prompt 17 ("Remaining limitations").

## 4. Deferred / open decisions — do NOT implement until requested

- Ordinary-win points, ELO, and any reward for team modes (`_team_finalize` is the single place to add it).
- Email verification and forgotten-password flow (needs Supabase email delivery and existing-account compatibility); email confirmation is currently disabled.
- Mobile responsiveness; homepage navbar width on narrow screens.
- Mixed registered/guest matching: 1v1 still allows all combinations; team rooms are strictly all-registered or all-guest. Ask before changing 1v1.
- Avatar uploads are intentionally not supported; guests are all named "Guest".

## 5. Important instructions

- Preserve working features; small targeted changes. Do not rewrite `useTypingEngine`, `MatchArena`, `TeamRoom` or the Realtime/RPC architecture.
- Never edit historical migrations; add new numbered ones. Do not claim a migration is applied unless verified. Applied so far (user-reported): 000–013, 015, 016, 017. 018 is written but not yet applied.
- `supabase.rpc(...)` builders are lazy: they only send when awaited or `.then()` is called (a missed `.then` once silently disabled the team heartbeat).
- Never print or commit `.env.local`. `dataabse_password_keyfury.txt` (plaintext DB password) sits one level above the project — do not read it; suggest removing/rotating. `test.js` in the project root is a stray debug script.
- Test accounts exist on the remote project; log-in must be done by the user, not the agent. Do not run npm/build/lint unless asked (the user runs them locally).
- Browser testing notes: only `localhost`, `127.0.0.1` and `[::1]` could reach Supabase from the in-app browser; hidden tabs are throttled (heartbeats can lapse). A scripted Supabase client was used for extra participants.

## 6. Manual requirements

- **Supabase dashboard:** Anonymous sign-ins must stay enabled; email confirmation disabled for the email/password flow; Realtime must allow private channels.
- **Dev server:** `npm run dev` (port 3000).
- **Assets:** all wallpapers referenced exist in `public/wallpapers/` (`1v1_v2.png`, `login_signup.jpg`, `profile.jpg`, `leaderboard.jpg`, ...).
