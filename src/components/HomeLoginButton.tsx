'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import SpecularButton from '@/components/SpecularButton';
import { MdLogin } from 'react-icons/md';
import { createClient } from '@/lib/supabase/client';

/**
 * Homepage "Log In" button. Starts from the server-read session (no flash for a
 * logged-in user) and follows the Supabase session afterwards, so a stale cached
 * page or a login/logout in another tab stays correct. Guests (anonymous) count
 * as not registered, so they still see Log In.
 */
export default function HomeLoginButton({ initialRegistered }: { initialRegistered: boolean }) {
  const router = useRouter();
  const [registered, setRegistered] = useState(initialRegistered);

  useEffect(() => {
    const supabase = createClient();
    supabase.auth.getUser().then(({ data: { user } }) => {
      setRegistered(!!user && !user.is_anonymous);
    });
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_e, session) => {
      const u = session?.user;
      setRegistered(!!u && !u.is_anonymous);
    });
    return () => subscription.unsubscribe();
  }, []);

  if (registered) return null;

  return (
    <SpecularButton
      id="btn-login"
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
      onClick={() => router.push('/login')}
    >
      <MdLogin size={18} />
      Log In
    </SpecularButton>
  );
}
