import { Suspense } from 'react';
import type { Metadata } from 'next';
import SpectatorRoom from '@/components/spectate/SpectatorRoom';

export const metadata: Metadata = {
  title: 'multitype · spectating',
};

export default function SpectatePage({ params }: { params: { kind: string; id: string } }) {
  const kind = params.kind === 'team' ? 'team' : params.kind === '1v1' ? '1v1' : null;
  if (!kind) return <main className="flex min-h-screen items-center justify-center bg-[#323437] text-white">Unknown room type.</main>;
  return (
    <Suspense fallback={null}>
      <SpectatorRoom key={params.id} kind={kind} matchId={params.id} />
    </Suspense>
  );
}
