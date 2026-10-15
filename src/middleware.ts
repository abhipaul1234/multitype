import { createServerClient, type CookieOptions } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';

export async function middleware(request: NextRequest) {
  let supabaseResponse = NextResponse.next({
    request,
  });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet: { name: string; value: string; options: CookieOptions }[]) {
          cookiesToSet.forEach(({ name, value, options }) => request.cookies.set(name, value));
          supabaseResponse = NextResponse.next({
            request,
          });
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          );
        },
      },
    }
  );

  // Refresh session if expired - required for SSR session handling
  const { data: { user } } = await supabase.auth.getUser();

  const { pathname } = request.nextUrl;

  const redirectWithSessionCookies = (path: string) => {
    const response = NextResponse.redirect(new URL(path, request.url));
    supabaseResponse.cookies.getAll().forEach((cookie) => response.cookies.set(cookie));
    return response;
  };

  // Protect /profile route
  const isRegistered = user && !user.is_anonymous;

  if (pathname.startsWith('/profile') && !isRegistered) {
    return redirectWithSessionCookies('/login');
  }

  // Redirect authenticated (registered) users away from /login
  if (pathname.startsWith('/login') && isRegistered) {
    return redirectWithSessionCookies('/profile');
  }

  return supabaseResponse;
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * - wallpapers/ (public assets)
     * - passages/ and datasets/ (public assets)
     * Feel free to modify this pattern to include more paths.
     */
    '/((?!_next/static|_next/image|favicon.ico|wallpapers|passages|datasets|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
};
