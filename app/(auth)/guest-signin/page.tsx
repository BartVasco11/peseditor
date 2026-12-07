'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { signIn } from 'next-auth/react';

export default function GuestSignInPage() {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const requestedUrl = new URLSearchParams(window.location.search).get('redirectUrl') ?? '/';
    const target = new URL(requestedUrl, window.location.origin);
    const redirectTo =
      target.origin === window.location.origin &&
      !target.pathname.startsWith('/api/auth') &&
      target.pathname !== '/guest-signin'
        ? `${target.pathname}${target.search}${target.hash}`
        : '/';

    void signIn('guest', { redirectTo }).catch(() => setFailed(true));
  }, []);

  return (
    <main className="flex min-h-dvh items-center justify-center bg-background p-6">
      <div className="flex max-w-sm flex-col items-center gap-4 text-center">
        {failed ? (
          <>
            <h1 className="text-lg font-semibold">Unable to start a guest session</h1>
            <p className="text-sm text-muted-foreground">
              The guest sign-in could not be completed. You can try signing in with an account instead.
            </p>
            <Link className="font-semibold underline" href="/login">
              Go to sign in
            </Link>
          </>
        ) : (
          <>
            <h1 className="text-lg font-semibold">Starting a guest session</h1>
            <p className="text-sm text-muted-foreground">Please wait while we prepare your workspace.</p>
          </>
        )}
      </div>
    </main>
  );
}
