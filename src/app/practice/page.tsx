import type { Metadata } from 'next';
import { Suspense } from 'react';
import { MdKeyboardAlt } from 'react-icons/md';
import Link from 'next/link';
import { MdArrowBack } from 'react-icons/md';
import PracticeEngine from '@/components/typing/PracticeEngine';
import AppSidebar from '@/components/AppSidebar';

export const metadata: Metadata = {
  title: 'multitype',
  description: 'Sharpen your typing speed solo. Practice passages in timed or passage mode.',
};

export default function PracticePage() {
  return (
    <main
      className="relative min-h-screen w-full flex items-center justify-center px-4 py-8 pl-[72px] md:pl-48"
      style={{ background: '#323437' }}
    >
      {/* Typing screens are distraction-free: solid charcoal, no wallpaper or effects. */}

      <div className="practice-chrome">
        <AppSidebar />
      </div>

      {/* Back link */}
      <Link
        href="/"
        id="btn-back-practice"
        className="practice-chrome absolute left-[84px] md:left-[204px] top-5 z-20 flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold text-white/50 transition-all hover:bg-white/10 hover:text-white"
      >
        <MdArrowBack size={15} />
        Home
      </Link>

      {/* Main card */}
      <div
        className="relative z-10 w-full max-w-[1500px] px-2 py-6"
      >
        {/* Header */}
        <div className="practice-chrome flex items-center gap-2 mb-5">
          <MdKeyboardAlt size={20} className="text-yellow-400" />
          <h1 className="text-sm font-black tracking-widest text-white/80">
            multi<span className="text-yellow-400">type</span> · practice
          </h1>
        </div>

        {/* Engine — dynamically imported to keep server bundle clean */}
        <Suspense
          fallback={
            <div className="flex items-center justify-center py-12">
              <div
                className="h-5 w-5 rounded-full border-2 border-yellow-400 border-t-transparent"
                style={{ animation: 'spin 0.8s linear infinite' }}
              />
            </div>
          }
        >
          <PracticeEngine />
        </Suspense>
      </div>

      {/* Blink-cursor & spin keyframes (used by child components) */}
      <style>{`
        @keyframes blink-cursor {
          0%, 100% { opacity: 1; }
          50%       { opacity: 0; }
        }
        @keyframes spin {
          to { transform: rotate(360deg); }
        }
        /* Focus mode: while a practice test is running the surrounding chrome fades out
           (set by PracticeEngine; moving the mouse brings it back). */
        .practice-chrome { transition: opacity 250ms ease; }
        body[data-practice-typing=true] .practice-chrome { opacity: 0; pointer-events: none; }
      `}</style>
    </main>
  );
}
