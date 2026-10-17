import { FaGithub, FaLinkedin } from 'react-icons/fa';

const VERSION = '1.0';

/** Minimal shared footer (Home, Profile, Friends, Leaderboard). Blends into the page background. */
export default function SiteFooter() {
  return (
    <footer className="relative z-10 w-full px-6 pb-5 pt-8 text-center text-[11px] text-white/45">
      <p className="text-xs font-medium text-white/60">Don&apos;t Just Type. Have Fun with Friends</p>
      <p className="mt-1 text-[11px] text-white/40">Typed into existence by Paul</p>
      <div className="mt-2 flex flex-wrap items-center justify-center gap-x-3 gap-y-1">
        <span>© 2026 multitype. All rights reserved.</span>
        <span aria-hidden="true">·</span>
        <span>Version {VERSION}</span>
        <span aria-hidden="true">·</span>
        {/* Display only: the icons and the Portfolio label intentionally do not link anywhere. */}
        <span role="img" aria-label="LinkedIn" className="text-white/50">
          <FaLinkedin size={15} />
        </span>
        <span role="img" aria-label="GitHub" className="text-white/50">
          <FaGithub size={15} />
        </span>
        <span aria-hidden="true">·</span>
        <span className="font-medium text-white/60">Portfolio</span>
      </div>
    </footer>
  );
}
