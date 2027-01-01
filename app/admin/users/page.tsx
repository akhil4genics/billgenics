'use client';

import Link from 'next/link';
import { useSession } from 'next-auth/react';
import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import useSWR from 'swr';
import { Search } from 'lucide-react';
import { apiUrl, authHeaders } from '@/lib/api';
import { Header } from '@/components/Header';
import { useConfirm } from '@/components/ConfirmDialog';

type AdminUser = {
  id: string;
  name: string;
  email: string;
  username: string;
  adminUser: boolean;
  activated: boolean;
  userVerified: boolean;
  disabled: boolean;
  createdAt: string | null;
  /** ISO time of the last completed sign-in; null if the user has never signed in. */
  lastLoginAt: string | null;
};

type UsersPage = { users: AdminUser[]; total: number; page: number; limit: number };

const PAGE_SIZE = 20;
const SEARCH_DEBOUNCE_MS = 400;

class RequestError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function fetchUsers(accessToken: string, q: string, page: number): Promise<UsersPage> {
  const params = new URLSearchParams({ q, page: String(page), limit: String(PAGE_SIZE) });
  const res = await fetch(apiUrl(`/api/admin/users?${params}`), {
    headers: await authHeaders(accessToken),
    cache: 'no-store',
  });
  const body = (await res.json().catch(() => ({}))) as Partial<UsersPage> & { error?: string };
  if (!res.ok) throw new RequestError(res.status, body.error || 'Failed to load users');
  return {
    users: Array.isArray(body.users) ? body.users : [],
    total: typeof body.total === 'number' ? body.total : 0,
    page: typeof body.page === 'number' ? body.page : page,
    limit: typeof body.limit === 'number' && body.limit > 0 ? body.limit : PAGE_SIZE,
  };
}

function formatDate(iso: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString('en-AU', { year: 'numeric', month: 'short', day: 'numeric' });
}

function formatLastSignIn(iso: string | null): string {
  if (!iso) return 'Never';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Never';
  return date.toLocaleString('en-AU', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

type StatusKind = 'active' | 'unverified' | 'deactivated';

const statusOf = (user: AdminUser): StatusKind =>
  user.disabled ? 'deactivated' : !user.userVerified || !user.activated ? 'unverified' : 'active';

const STATUS_BADGE: Record<StatusKind, { label: string; className: string }> = {
  active: { label: 'Active', className: 'bg-success/10 text-success' },
  unverified: { label: 'Unverified', className: 'bg-warning/15 text-foreground' },
  deactivated: { label: 'Deactivated', className: 'bg-danger/10 text-danger' },
};

const badgeClass = 'inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium';

function AdminsOnly() {
  return (
    <div className='min-h-screen bg-background font-sans'>
      <Header />
      <main className='pt-28 pb-24'>
        <div className='mx-auto max-w-3xl px-4 text-center sm:px-6 lg:px-8'>
          <div className='rounded-3xl border border-border bg-card p-12'>
            <h1 className='text-2xl font-bold text-foreground'>Admins only</h1>
            <p className='mt-3 text-muted'>This area is restricted to BillGenics administrators.</p>
            <Link
              href='/account'
              className='mt-6 inline-block rounded-full bg-primary px-5 py-2.5 text-sm font-semibold text-white hover:bg-primary-hover'
            >
              Back to your account
            </Link>
          </div>
        </div>
      </main>
    </div>
  );
}

export default function AdminUsersPage() {
  const { data: session, status } = useSession({ required: true });
  const confirm = useConfirm();

  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [busyId, setBusyId] = useState<string | null>(null);

  const isAdmin = session?.user?.adminUser === true;
  const accessToken = session?.accessToken ?? '';
  const selfId = session?.user?.id;

  // Debounce the search box; a new query always starts from page 1.
  useEffect(() => {
    const id = setTimeout(() => {
      setQuery(search.trim());
      setPage(1);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(id);
  }, [search]);

  // Keyed on the admin's id (never the token); the token is only read by the fetcher.
  const { data, error, isLoading, isValidating, mutate } = useSWR<UsersPage, RequestError>(
    status === 'authenticated' && isAdmin && accessToken ? ['admin-users', selfId, query, page] : null,
    () => fetchUsers(accessToken, query, page),
    { keepPreviousData: true, revalidateOnFocus: false }
  );

  async function setDisabled(user: AdminUser, disabled: boolean) {
    const ok = await confirm(
      disabled
        ? {
            title: `Deactivate ${user.name || user.email}?`,
            message:
              'They will be signed out and unable to sign in until you reactivate the account. None of their data is deleted.',
            confirmText: 'Deactivate',
            danger: true,
          }
        : {
            title: `Reactivate ${user.name || user.email}?`,
            message: 'They will be able to sign in again straight away.',
            confirmText: 'Reactivate',
          }
    );
    if (!ok) return;

    setBusyId(user.id);
    try {
      const res = await fetch(apiUrl(`/api/admin/users/${encodeURIComponent(user.id)}`), {
        method: 'PATCH',
        headers: await authHeaders(accessToken),
        body: JSON.stringify({ disabled }),
      });
      const body = (await res.json().catch(() => ({}))) as { user?: AdminUser; error?: string };
      if (!res.ok || !body.user) {
        toast.error(body.error || 'Failed to update the account');
        return;
      }
      const updated = body.user;
      await mutate(
        (current) =>
          current ? { ...current, users: current.users.map((u) => (u.id === updated.id ? updated : u)) } : current,
        { revalidate: false }
      );
      toast.success(disabled ? 'Account deactivated' : 'Account reactivated');
    } catch {
      toast.error('Failed to update the account');
    } finally {
      setBusyId(null);
    }
  }

  if (status === 'loading') {
    return (
      <div className='flex min-h-screen items-center justify-center bg-background'>
        <div className='h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent' />
      </div>
    );
  }

  // A stale session can still say "admin" after the flag was removed — trust the API's 403.
  if (!isAdmin || error?.status === 403) return <AdminsOnly />;

  const users = data?.users ?? [];
  const total = data?.total ?? 0;
  const limit = data?.limit ?? PAGE_SIZE;
  const pageCount = Math.max(1, Math.ceil(total / limit));
  const firstRow = total === 0 ? 0 : (page - 1) * limit + 1;
  const lastRow = Math.min(total, (page - 1) * limit + users.length);

  return (
    <div className='min-h-screen bg-background font-sans'>
      <Header />
      <main className='pt-28 pb-24'>
        <div className='mx-auto max-w-6xl px-4 sm:px-6 lg:px-8'>
          <div className='flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-center'>
            <div>
              <h1 className='text-3xl font-bold tracking-tight text-foreground'>Users</h1>
              <p className='mt-1 text-sm text-muted'>
                Search accounts, see when they last signed in, and deactivate or reactivate access.
              </p>
            </div>
            <Link
              href='/admin/blogs'
              className='inline-flex items-center gap-2 rounded-full border border-border px-5 py-2.5 text-sm font-semibold text-foreground hover:bg-secondary'
            >
              Blog admin
            </Link>
          </div>

          <div className='mt-6'>
            <label htmlFor='user-search' className='sr-only'>
              Search users
            </label>
            <div className='relative max-w-md'>
              <Search className='pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted' aria-hidden />
              <input
                id='user-search'
                type='search'
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder='Search by name, email or username'
                autoComplete='off'
                maxLength={100}
                className='min-h-[44px] w-full rounded-xl border border-border bg-card py-2.5 pl-10 pr-4 text-sm text-foreground outline-none transition placeholder:text-muted/70 focus:border-primary focus:ring-4 focus:ring-primary/15'
              />
            </div>
          </div>

          <div className='mt-6 overflow-hidden rounded-2xl border border-border bg-card' aria-busy={isValidating}>
            {isLoading && !data ? (
              <div className='flex justify-center py-16' role='status' aria-label='Loading users'>
                <div className='h-6 w-6 animate-spin rounded-full border-4 border-primary border-t-transparent' />
              </div>
            ) : error && !data ? (
              <div className='flex flex-col items-center gap-3 py-16 text-center'>
                <p className='text-muted'>{error.message || 'Failed to load users.'}</p>
                <button
                  type='button'
                  onClick={() => mutate()}
                  className='rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-secondary'
                >
                  Retry
                </button>
              </div>
            ) : users.length === 0 ? (
              <div className='py-16 text-center text-muted'>
                {query ? `No users match “${query}”.` : 'No users yet.'}
              </div>
            ) : (
              <div className='overflow-x-auto'>
                <table className='w-full min-w-[720px] text-left text-sm'>
                  <caption className='sr-only'>BillGenics user accounts</caption>
                  <thead className='border-b border-border bg-secondary/50 text-xs font-semibold uppercase tracking-wider text-muted'>
                    <tr>
                      <th scope='col' className='px-5 py-3'>User</th>
                      <th scope='col' className='px-5 py-3'>Status</th>
                      <th scope='col' className='px-5 py-3'>Joined</th>
                      <th scope='col' className='px-5 py-3'>Last sign-in</th>
                      <th scope='col' className='px-5 py-3 text-right'>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {users.map((user) => {
                      const badge = STATUS_BADGE[statusOf(user)];
                      const isSelf = user.id === selfId;
                      // The API refuses to change yourself or another admin, so don't offer it.
                      const locked = isSelf || user.adminUser;
                      return (
                        <tr key={user.id} className='border-t border-border'>
                          <td className='px-5 py-4'>
                            <div className='font-medium text-foreground'>
                              {user.name || '—'}
                              {isSelf && <span className='ml-2 text-xs font-normal text-muted'>(you)</span>}
                            </div>
                            <div className='text-xs text-muted'>{user.email}</div>
                            {user.username && <div className='text-xs text-muted'>@{user.username}</div>}
                          </td>
                          <td className='px-5 py-4'>
                            <div className='flex flex-wrap gap-1.5'>
                              <span className={`${badgeClass} ${badge.className}`}>{badge.label}</span>
                              {user.adminUser && <span className={`${badgeClass} bg-primary/10 text-primary`}>Admin</span>}
                            </div>
                          </td>
                          <td className='whitespace-nowrap px-5 py-4 text-muted'>{formatDate(user.createdAt)}</td>
                          <td className='whitespace-nowrap px-5 py-4 text-muted'>{formatLastSignIn(user.lastLoginAt)}</td>
                          <td className='px-5 py-4 text-right'>
                            {locked ? (
                              <span className='text-xs text-muted'>{isSelf ? 'Your account' : 'Admin account'}</span>
                            ) : user.disabled ? (
                              <button
                                type='button'
                                onClick={() => setDisabled(user, false)}
                                disabled={busyId === user.id}
                                className='rounded-lg bg-primary/10 px-3 py-1.5 text-xs font-medium text-primary hover:bg-primary/20 disabled:cursor-not-allowed disabled:opacity-50'
                              >
                                {busyId === user.id ? 'Saving…' : 'Reactivate'}
                              </button>
                            ) : (
                              <button
                                type='button'
                                onClick={() => setDisabled(user, true)}
                                disabled={busyId === user.id}
                                className='rounded-lg bg-danger/10 px-3 py-1.5 text-xs font-medium text-danger hover:bg-danger/20 disabled:cursor-not-allowed disabled:opacity-50'
                              >
                                {busyId === user.id ? 'Saving…' : 'Deactivate'}
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {total > 0 && (
            <nav className='mt-4 flex items-center justify-between gap-4' aria-label='Pagination'>
              <p className='text-sm text-muted' aria-live='polite'>
                Showing {firstRow}–{lastRow} of {total}
              </p>
              <div className='flex items-center gap-2'>
                <button
                  type='button'
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  disabled={page <= 1}
                  className='rounded-lg border border-border px-3 py-1.5 text-sm font-medium text-foreground hover:bg-secondary disabled:cursor-not-allowed disabled:opacity-50'
                >
                  Previous
                </button>
                <span className='text-sm text-muted'>
                  Page {page} of {pageCount}
                </span>
                <button
                  type='button'
                  onClick={() => setPage((p) => Math.min(pageCount, p + 1))}
                  disabled={page >= pageCount}
                  className='rounded-lg border border-border px-3 py-1.5 text-sm font-medium text-foreground hover:bg-secondary disabled:cursor-not-allowed disabled:opacity-50'
                >
                  Next
                </button>
              </div>
            </nav>
          )}
        </div>
      </main>
    </div>
  );
}
