import { useAppStore, type AccountSession } from './store';
import type { SubscriptionData, SubscriptionInput } from './components/subscriptions/model';

const tabStorageKey = 'mopay-tab';
const BASE = (import.meta as any).env.VITE_API_BASE || '';
export class ApiError extends Error {
  status: number;
  retryAfterSeconds: number | null;
  body: any;
  constructor(message: string, status: number, retryAfterSeconds: number | null, body: any) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
    this.body = body;
  }
}

function authHeaders() {
  const { account, demo } = useAppStore.getState();
  const token = demo !== false ? sessionStorage.getItem('pin-token') : null;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (demo === false) headers['X-Mopay-Request'] = '1';
  if (account) headers['X-Mopay-Account'] = account.id;
  const tab = demo !== true ? sessionStorage.getItem(tabStorageKey) : null;
  if (tab) headers['X-Mopay-Tab'] = tab;
  if (token) headers['X-Mopay-Session'] = token;
  return headers;
}

export async function api(path: string, init?: RequestInit) {
  const current = useAppStore.getState().account;
  const headers = authHeaders();
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) },
  });
  const retryAfterRaw = res.headers.get('retry-after');
  const retryAfterSeconds = retryAfterRaw ? Number(retryAfterRaw) : null;
  const isJson = res.headers.get('content-type')?.includes('json');
  const body = isJson ? await res.json() : await res.text();
  if (!res.ok) {
    if (res.status === 401 && path !== '/api/pin/verify' && path !== '/api/pin/logout') {
      sessionStorage.removeItem('pin-token');
      sessionStorage.removeItem('pin-ok');
      if (body?.error === 'AUTH_REQUIRED' && useAppStore.getState().account === current &&
          sessionStorage.getItem(tabStorageKey) === (headers['X-Mopay-Tab'] ?? null)) {
        sessionStorage.removeItem(tabStorageKey);
        if (current) useAppStore.getState().setAccount(null);
      }
      if (useAppStore.getState().demo) useAppStore.getState().setPinSession(false);
    }
    const message = typeof body === 'string'
      ? body
      : body?.message || body?.error || `API request failed (${res.status})`;
    throw new ApiError(message, res.status, Number.isFinite(retryAfterSeconds ?? NaN) ? retryAfterSeconds : null, body);
  }
  const tab = res.headers.get('X-Mopay-Tab');
  if (path.startsWith('/api/account/') && tab && /^[A-Za-z0-9_-]{43}$/.test(tab)) {
    sessionStorage.setItem(tabStorageKey, tab);
  }
  if (path === '/api/account/logout' || (path === '/api/account/session' && init?.method === 'DELETE')) {
    sessionStorage.removeItem(tabStorageKey);
  }
  return body;
}
export const savingsQueryKey = ['savings'] as const;
export type WorkbookCollection = 'savings' | 'subscriptions';
export type CollectionImportMode = 'skip' | 'append' | 'replace';

const accountRequest = (path: string, body: object, method = 'POST') =>
  api(`/api/account${path}`, { method, body: JSON.stringify(body) });
type ActivatedAccount = AccountSession & { recoveryCodes: string[] };
export type RecoveryMode = 'mfa' | 'password' | 'full';
export type AuthenticatorSetup = { challenge: string; secret: string; qrCode: string };

export const Api = {
  account: {
    session: (): Promise<AccountSession> => api('/api/account/session'),
    login: (login: string, password: string): Promise<AccountSession | { challenge: string; canTrustBrowser?: boolean }> =>
      accountRequest('/login', { login, password }),
    verify: (challenge: string, code: string, trustBrowser: boolean): Promise<AccountSession> =>
      accountRequest('/login/verify', { challenge, code, trustBrowser }),
    forgetTrustedBrowsers: () => accountRequest('/trusted-browsers', {}, 'DELETE'),
    activate: (login: string, activationCode: string, password: string): Promise<AuthenticatorSetup> =>
      accountRequest('/activate', { login, activationCode, password }),
    recover: (login: string, recoveryCode: string, mode: RecoveryMode, password: string):
      Promise<{ challenge: string; secret?: string; qrCode?: string }> =>
      accountRequest('/recover', { login, recoveryCode, mode, password }),
    verifyRecovery: (challenge: string, code: string): Promise<ActivatedAccount> =>
      accountRequest('/recover/verify', { challenge, code }),
    issueRecovery: (id: string, mode: Exclude<RecoveryMode, 'full'>):
      Promise<{ login: string; code: string; expiresAt: number; mode: RecoveryMode }> =>
      accountRequest(`/users/${id}/recovery`, { mode }),
    verifyActivation: (challenge: string, code: string): Promise<ActivatedAccount> =>
      accountRequest('/activate/verify', { challenge, code }),
    logout: () => accountRequest('/logout', {}),
    reauthenticate: (password: string, code: string, deleteAccountId?: string) => accountRequest('/reauthenticate', { password, code, deleteAccountId }),
    changePassword: (password: string) => accountRequest('/password', { password }),
    beginMfa: (): Promise<AuthenticatorSetup> => accountRequest('/mfa', {}),
    changeMfa: (challenge: string, code: string): Promise<{ recoveryCodes: string[] }> =>
      accountRequest('/mfa/verify', { challenge, code }),
    remove: (confirm: string) => accountRequest('/session', { confirm }, 'DELETE'),
    users: (): Promise<{
      legacyAvailable: boolean;
      users: Array<{ id: string; login: string; status: string; lastLoginAt: number | null }>;
      events: Array<{ id: number; login: string | null; recordedAt: number; event: string }>;
    }> => api('/api/account/users'),
    create: (login: string) => accountRequest('/users', { login }),
    deleteUser: (id: string) => accountRequest(`/users/${id}`, {}, 'DELETE'),
    claimLegacy: (id: string) => accountRequest(`/users/${id}/claim-legacy`, {}),
    renew: (id: string) => accountRequest(`/users/${id}/activation`, {}),
    access: (id: string, action: 'block' | 'unblock' | 'revoke') => accountRequest(`/users/${id}/access`, { action }),
  },
  meta: () => api('/api/meta'),
  verifyPin: (pin: string) => api('/api/pin/verify', { method: 'POST', body: JSON.stringify({ pin }) }),
  logoutPin: () => api('/api/pin/logout', { method: 'POST', body: JSON.stringify({}) }),
  years: {
    list: () => api('/api/years'),
    exists: () => api('/api/years/exists'),
    add: (year: number, basedOnYear?: number) => api('/api/years', { method: 'POST', body: JSON.stringify({ year, basedOnYear }) }),
    remove: (years: number[]) => api('/api/years', { method: 'DELETE', body: JSON.stringify({ years }) }),
  },
  subscriptions: {
    list: (month: string | null): Promise<SubscriptionData> =>
      api(month ? `/api/subscriptions?month=${encodeURIComponent(month)}` : '/api/subscriptions'),
    save: (input: SubscriptionInput, id?: number) =>
      api(id === undefined ? '/api/subscriptions' : `/api/subscriptions/${id}`, { method: id === undefined ? 'POST' : 'PATCH', body: JSON.stringify(input) }),
    archive: (id: number) => api(`/api/subscriptions/${id}/archive`, { method: 'POST' }),
    remove: (id: number) => api(`/api/subscriptions/${id}`, { method: 'DELETE' }),
  },
  entries: {
    list: (type: 'income'|'expense', year: number) => api(`/api/entries?type=${type}&year=${year}`),
    add: (payload: { type: 'income'|'expense'; year: number; name: string; groupId?: number | null }) => api('/api/entries', { method: 'POST', body: JSON.stringify(payload) }),
    patch: (id: number, payload: any) => api(`/api/entries/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
    remove: (ids: number[]) => api('/api/entries', { method: 'DELETE', body: JSON.stringify({ ids }) }),
    reorder: (orderedIds: number[]) => api('/api/entries/reorder', { method: 'POST', body: JSON.stringify({ orderedIds }) })
  },
  entryGroups: {
    list: (type: 'income' | 'expense', year: number) => api(`/api/entry-groups?type=${type}&year=${year}`),
    add: (payload: { type: 'income' | 'expense'; year: number; name: string }) =>
      api('/api/entry-groups', { method: 'POST', body: JSON.stringify(payload) }),
    patch: (id: number, payload: { name?: string; sortIndex?: number }) =>
      api(`/api/entry-groups/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
    remove: (ids: number[]) => api('/api/entry-groups', { method: 'DELETE', body: JSON.stringify({ ids }) }),
    reorder: (payload: { type: 'income' | 'expense'; year: number; orderedIds: number[] }) =>
      api('/api/entry-groups/order', { method: 'PATCH', body: JSON.stringify(payload) }),
  },
  savings: {
    list: () => api('/api/savings'),
    addGoal: (payload: { name: string; targetValue: number | null }) => api('/api/savings', { method: 'POST', body: JSON.stringify(payload) }),
    updateGoal: (id: number, payload: { name?: string; targetValue?: number | null }) => api(`/api/savings/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
    removeGoal: (id: number) => api(`/api/savings/${id}`, { method: 'DELETE' }),
    addItem: (goalId: number) => api(`/api/savings/${goalId}/items`, { method: 'POST', body: JSON.stringify({}) }),
    updateItem: (itemId: number, payload: { name?: string; value?: number }) => api(`/api/savings/items/${itemId}`, { method: 'PATCH', body: JSON.stringify(payload) }),
    removeItem: (itemId: number) => api(`/api/savings/items/${itemId}`, { method: 'DELETE' }),
  },
  encryption: {
    status: () => api('/api/encryption/status'),
    noticeAck: () => api('/api/encryption/notice-ack', { method: 'POST', body: JSON.stringify({}) }),
  },
  tags: {
    list: (year: number) => api(`/api/tags?year=${year}`),
    save: (payload: { entryId: number; month: string; color: string; text: string }) =>
      api('/api/tags', { method: 'POST', body: JSON.stringify(payload) }),
    remove: (entryId: number, month: string) =>
      api(`/api/tags?entryId=${entryId}&month=${month}`, { method: 'DELETE' }),
  },
  exportWorkbook: async (selection: { years: number[]; savings: boolean; subscriptions: boolean }) => {
    const res = await fetch(`${BASE}/api/export`, {
      method: 'POST',
      body: JSON.stringify(selection),
      headers: authHeaders(),
    });
    if (res.status === 413 && res.headers.get('content-type')?.includes('application/json')) {
      const body = await res.json();
      if (body?.error === 'EXPORT_LIMIT_EXCEEDED' && typeof body.message === 'string') {
        throw new ApiError(body.message, res.status, null, body);
      }
    }
    if (!res.ok) {
      const body = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
      throw new ApiError(body?.message || 'Export failed', res.status, null, body);
    }
    const blob = await res.blob(); const url = URL.createObjectURL(blob); const a = document.createElement('a');
    a.href = url; a.download = 'mopay_export.xlsx'; a.click(); URL.revokeObjectURL(url);
  },
  downloadImportTemplate: async () => {
    const res = await fetch(`${BASE}/api/import/template`, { headers: authHeaders() });
    if (!res.ok) throw new Error('Template download failed');
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'mopay_import_template.xlsx';
    a.click();
    URL.revokeObjectURL(url);
  },
  validateImportTemplate: (payload: { name: string; data: string }) =>
    api('/api/import/validate', { method: 'POST', body: JSON.stringify(payload) }),
  importData: (payload: { name: string; data: string; overwriteYears: number[]; importYears: number[]; collections: Record<WorkbookCollection, CollectionImportMode>; replacementRevisions: Record<string, string> }) =>
    api('/api/import', { method: 'POST', body: JSON.stringify(payload) }),
};
