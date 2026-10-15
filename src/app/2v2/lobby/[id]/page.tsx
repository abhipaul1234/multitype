import type { Metadata } from 'next';
import TeamRoom from '@/components/team/TeamRoom';

export const metadata: Metadata = {
  title: 'multitype',
};

export default function TeamLobbyPage({ params }: { params: { id: string } }) {
  return <TeamRoom key={params.id} matchId={params.id} />;
}
