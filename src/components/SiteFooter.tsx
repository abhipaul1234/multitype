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
        <a
          href="https://www.linkedin.com/in/abhinabapaul1234/"
          target="_blank"
          rel="noopener noreferrer"
          aria-label="LinkedIn"
          className="text-white/50 transition hover:text-white"
        >
          <FaLinkedin size={15} />
        </a>
        <a
          href="https://github.com/abhipaul1234"
          target="_blank"
          rel="noopener noreferrer"
          aria-label="GitHub"
          className="text-white/50 transition hover:text-white"
        >
          <FaGithub size={15} />
        </a>
        <span aria-hidden="true">·</span>
        <a
          href="https://abhinabapaul.vercel.app/"
          target="_blank"
          rel="noopener noreferrer"
          className="font-medium text-white/60 transition hover:text-white"
        >
          Portfolio
        </a>
      </div>
    </footer>
  );
}
