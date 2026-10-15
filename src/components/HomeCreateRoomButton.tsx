'use client';

import { MdMeetingRoom } from 'react-icons/md';
import LoaderLink from '@/components/LoaderLink';
import SpecularButton from '@/components/SpecularButton';

/** Homepage primary CTA: SpecularButton trigger driven by the shared action-level loader. */
export default function HomeCreateRoomButton({ showNoLogin }: { showNoLogin: boolean }) {
  return (
    <LoaderLink
      href="/1v1"
      message="Opening 1v1 Arena…"
      renderTrigger={({ onClick }) => (
        <SpecularButton
          id="btn-create-room"
          size="lg"
          radius={18}
          tint="#ffffff"
          tintOpacity={0.04}
          textColor="#f5f5f5"
          lineColor="#ffffff"
          baseColor="#525252"
          intensity={1}
          idleIntensity={0.35}
          shineSize={10}
          shineFade={34}
          thickness={1.2}
          glow={1}
          followMouse
          proximity={250}
          onClick={onClick}
        >
          <MdMeetingRoom size={18} />
          <span>Create Room or Join Room</span>
          {showNoLogin && (
            <span
              className="rounded-md px-1.5 py-0.5 text-[10px] font-black uppercase tracking-widest"
              style={{ background: 'rgba(0,0,0,0.25)' }}
            >
              No Login
            </span>
          )}
        </SpecularButton>
      )}
    >
      {null}
    </LoaderLink>
  );
}
