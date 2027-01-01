import NextAuth from 'next-auth';
import Credentials from 'next-auth/providers/credentials';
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
  ],
  callbacks: {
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
