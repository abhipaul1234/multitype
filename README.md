<div align="center">

# multitype

**A competitive, real-time typing game.** Practice solo, duel a friend in 1v1, or squad up in 2v2 and 1v2 team battles.

Next.js 14 · TypeScript · Supabase · Realtime

</div>

---

## Features

### Typing
- **Practice mode** with timed rounds of **30 / 60 / 90 / 120 seconds**, or a single **Passage**.
- **Easy** (random common words) and **Hard** (full paragraphs with capitals and punctuation).
- A distraction-free test: while you type, only the timer and the text are visible.
- A smooth gliding caret, and **Space jumps to the next word**.
- A results screen with an interactive per-second graph (WPM, raw, burst, errors), accuracy, consistency and character counts.

### Multiplayer
- **1v1 duels** with room codes, a ready check, a server-synchronised countdown and live opponent stats.
- **2v2 and 1v2 team battles** with swap requests, a ready check, team scores (the average of each player's score) and rematches.
- **Final Score = WPM × accuracy ÷ 100**. A higher score wins.
- Forfeits, rematches, and a results screen that explains how the score is calculated.
- Every round length and difficulty is chosen by the room creator and shared with everyone in the room.

### Social
- Register or play instantly as a **guest** (no sign-up).
- **Player ID** (4 digits), **friends** (search by ID), and a **friends-only leaderboard**.
- Customisable **DiceBear avatars** (60+ styles).

### Trust and security
- The server decides countdowns, results, forfeits and points. Clients never send a winner.
- Row Level Security with RPC-only writes (`SECURITY DEFINER` functions), explicit execute grants, and plausibility limits on submitted results.
- Anti-farming rules for the forfeit reward: minimum play time, a per-pair cooldown and a daily cap.

## Tech stack

| Area | Technology |
|---|---|
| Framework | Next.js 14 (App Router), React 18, TypeScript |
| Styling | Tailwind CSS |
| Backend | Supabase: Auth (email/password and anonymous guests), Postgres with RLS, Realtime (private channels, Presence, Broadcast) |
| Rendering | OGL (WebGL background), plain SVG for charts |

## Getting started

### Prerequisites
- Node.js 18 or newer
- A [Supabase](https://supabase.com) project

### 1. Install

```bash
npm install
```

### 2. Configure environment variables

Create `.env.local` in the project root (it is git-ignored):

```env
NEXT_PUBLIC_SUPABASE_URL=your-project-url
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=your-publishable-key
```

Only the **publishable** key is used. Never put a service-role key or database password in this project.

### 3. Set up Supabase

1. In the Supabase dashboard, enable **Anonymous sign-ins** (used for guests).
2. Disable email confirmation for the email/password flow (it is not implemented yet).
3. Make sure **Realtime** allows private channels.
4. Apply every file in [`supabase/migrations/`](supabase/migrations) **in numeric order** in the SQL Editor (000 → 020; numbers 003 and 014 intentionally do not exist).

Never edit an applied migration. Add a new numbered one instead.

### 4. Run

```bash
npm run dev
```

Open <http://localhost:3000>.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Start the development server |
| `npm run build` | Production build |
| `npm run start` | Serve the production build |
| `npm run lint` | Run ESLint |

## Project structure

```
src/
  app/                 Pages: home, practice, 1v1 (+ lobby), 2v2 (+ lobby), friends, leaderboard, profile, login
  components/
    typing/            Typing engine, text sources, practice results and graph
    1v1/               Duel arena, opponent stats, results
    team/              Team lobby, arena, results, room state
    ...                Shared UI (navbar, sidebar, avatars, loaders)
  lib/                 Supabase clients, avatar helpers, server clock
  middleware.ts        Session handling
supabase/migrations/   Database schema, RPCs, RLS and security hardening
public/                Wallpapers, passages, word-frequency dataset
```

## How it works

- **Typing engine:** a pub/sub store drives the UI directly, so keystrokes never re-render the whole page.
- **Shared text:** a match stores a seed (Easy) or a passage key (Hard), so every player gets identical text.
- **Server time:** `get_server_time()` lets clients correct for clock differences so everyone sees the same countdown.
- **Team battles** live in their own tables and RPCs, separate from 1v1.

## Documentation

- [`PROJECT_CONTEXT.md`](PROJECT_CONTEXT.md): full history, design decisions and test logs.
- [`NEXT_SESSION_HANDOFF.md`](NEXT_SESSION_HANDOFF.md): current status and open items.

## Known limitations

- Result values (WPM, accuracy) are reported by the client and checked only for plausibility, not verified keystroke by keystroke.
- Email verification, password recovery and mobile layout are not done yet.
- Team battles award no points.

## Credits

- Avatars by [DiceBear](https://www.dicebear.com) (each style carries its own licence, shown in the app).
- Easy-mode words from the [wordfreq](https://github.com/rspeer/wordfreq) dataset (CC BY-SA 4.0). See [`public/datasets/README-wordfreq-en-25000.md`](public/datasets/README-wordfreq-en-25000.md).
- Built by **Paul**: [portfolio](https://abhinabapaul.vercel.app/).
