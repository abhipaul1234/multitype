import type { Metadata } from 'next';
import { Suspense } from 'react';
import TeamBattleClient from './TeamBattleClient';

export const metadata: Metadata = {
  title: 'multitype',
  description: 'Squad up in 2v2 or 1v2 team typing battles. Team score is the average of each player’s score.',
};

export default function TeamBattlePage() {
  return (
    <Suspense fallback={null}>
      <TeamBattleClient />
    </Suspense>
  );
}
