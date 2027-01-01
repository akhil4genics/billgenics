import NextAuth from 'next-auth';
import Credentials from 'next-auth/providers/credentials';
import Google from 'next-auth/providers/google';
import jwt from 'jsonwebtoken';

// Resolved lazily — Amplify Secrets are only injected at runtime, not at build time.
function getNextAuthSecret(): string {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) {
    throw new Error(
      'NEXTAUTH_SECRET is not set. In production, configure it via Amplify Secrets; locally, set it in .env.local.'
    );
  }
  return secret;
}

export const { handlers, signIn, signOut, auth } = NextAuth({
  trustHost: true,
  providers: [
    // Credentials are checked by the server actions in app/(auth)/signin/actions.ts,
    // which also run two-step verification; they hand this provider a short-lived,
    // single-use login *ticket* minted by the backend. Passwords never reach here,
    // so `authorize` cannot mint a session that skipped the required second factor.
    Credentials({
      name: 'Credentials',
      credentials: {
        ticket: { label: 'Ticket', type: 'text' },
      },
      async authorize(credentials) {
        const ticket = typeof credentials?.ticket === 'string' ? credentials.ticket : null;
        if (!ticket) return null;

        try {
          const backendUrl = process.env.BACKEND_URL;
          if (!backendUrl) {
            console.error('BACKEND_URL is not configured');
            return null;
          }

          const response = await fetch(`${backendUrl}/api/auth/ticket`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ticket }),
            cache: 'no-store',
          });

          if (!response.ok) return null;

          const user = await response.json();
          return user; // { id, email, name, firstName, username, adminUser }
        } catch {
          // Never log the error object here: it can carry the request body (the ticket).
          console.error('Auth error: ticket exchange failed');
          return null;
        }
      },
    }),
    // Static process.env references are required: on Amplify these values reach the server bundle
    // through next.config.ts `env` (build-time inlining), which NextAuth's own dynamic env lookup
    // would miss.
    Google({
      clientId: process.env.AUTH_GOOGLE_ID,
      clientSecret: process.env.AUTH_GOOGLE_SECRET,
    }),
  ],
  callbacks: {
    async signIn({ user, account, profile }) {
      if (account?.provider !== 'google') return true;

      // Only trust the Google email once Google itself has verified it.
      if (!profile?.email || profile.email_verified !== true) {
        return '/signin?error=google_unverified_email';
      }

      const backendUrl = process.env.BACKEND_URL;
      if (!backendUrl) {
        console.error('BACKEND_URL is not configured');
        return false;
      }

      // Short-lived assertion proving to the backend that Google authenticated this profile.
      // `purpose` keeps it distinct from the 30-day access tokens signed with the same secret.
      const assertion = jwt.sign(
        {
          purpose: 'google-oauth',
          email: profile.email,
          firstName: profile.given_name,
          lastName: profile.family_name,
          name: profile.name,
        },
        getNextAuthSecret(),
        { algorithm: 'HS256', expiresIn: '60s' }
      );

      try {
        const response = await fetch(`${backendUrl}/api/auth/oauth`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ assertion }),
          cache: 'no-store',
        });

        if (!response.ok) {
          const data = await response.json().catch(() => null);
          if (data?.code === 'account_disabled') return '/signin?error=account_disabled';
          return '/signin?error=google_failed';
        }

        const backendUser = await response.json();
        // For OAuth sign-ins user.id is a random UUID, not our Mongo _id. The jwt callback mints
        // the backend access token from user.id, so it must carry the real account id first.
        user.id = backendUser.id;
        user.email = backendUser.email;
        user.name = backendUser.name;
        user.firstName = backendUser.firstName;
        user.username = backendUser.username;
        (user as { adminUser?: boolean }).adminUser = backendUser.adminUser === true;
        return true;
      } catch {
        // Never log the error object: it can carry the request body (the assertion).
        console.error('Google sign-in: backend exchange failed');
        return '/signin?error=google_failed';
      }
    },
    async jwt({ token, user }) {
      if (user) {
        token.id = user.id;
        token.firstName = user.firstName;
        token.username = user.username;
        token.adminUser = (user as { adminUser?: boolean }).adminUser === true;
        // Create access token for Express API calls (verified by backend using AUTH_SECRET)
        token.accessToken = jwt.sign(
          { id: user.id, email: user.email },
          getNextAuthSecret(),
          { expiresIn: '30d' }
        );
      }
      return token;
    },
    async session({ session, token }) {
      if (session.user) {
        session.user.id = token.id as string;
        session.user.firstName = token.firstName as string;
        session.user.username = token.username as string;
        session.user.adminUser = token.adminUser === true;
      }
      session.accessToken = token.accessToken as string;
      return session;
    },
  },
  pages: {
    signIn: '/signin',
    error: '/signin',
  },
  session: {
    strategy: 'jwt',
    maxAge: 30 * 24 * 60 * 60, // 30 days
  },
  secret: process.env.NEXTAUTH_SECRET,
});
