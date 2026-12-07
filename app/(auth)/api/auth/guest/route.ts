import { signIn } from '@/app/(auth)/auth';
import { isDevelopmentEnvironment } from '@/lib/auth-constants';
import { getToken } from 'next-auth/jwt';
import { NextResponse } from 'next/server';

export async function GET(request: Request) {
  const requestUrl = new URL(request.url);
  const token = await getToken({
    req: request,
    secret: process.env.AUTH_SECRET,
    secureCookie: !isDevelopmentEnvironment,
  });

  if (token) {
    return NextResponse.redirect(new URL('/', request.url));
  }

  const requestedUrl = requestUrl.searchParams.get('redirectUrl') || '/';
  const target = new URL(requestedUrl, requestUrl.origin);
  const redirectTo =
    target.origin === requestUrl.origin &&
    !target.pathname.startsWith('/api/auth') &&
    target.pathname !== '/guest-signin'
      ? `${target.pathname}${target.search}${target.hash}`
      : '/';

  return signIn('guest', { redirect: true, redirectTo });
}
