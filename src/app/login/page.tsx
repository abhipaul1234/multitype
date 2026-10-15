import type { Metadata } from 'next';
import LoginForm from './LoginForm';

export const metadata: Metadata = {
  title: 'multitype',
  description: 'Sign in to track your WPM stats, climb the leaderboard, and save your match history.',
};

export default function LoginPage() {
  return <LoginForm />;
}
