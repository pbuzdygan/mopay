import { create } from 'zustand';
import type { MonthKey } from './utils/months';
import type { SubscriptionView } from './components/subscriptions/model';

function normalizeVersion(value: string | null | undefined) {
  if (!value) return null;
  return value.trim().replace(/^v/i, '');
}

function isDevVersion(value: string | null) {
  if (!value) return false;
  return /^dev/i.test(value);
}

function parseVersionParts(value: string | null) {
  if (!value) return [];
  return value
    .split(/[^0-9]+/g)
    .filter(Boolean)
    .map((part) => Number(part) || 0);
}

function parseDevVersionParts(value: string | null) {
  if (!value) return [];
  const normalized = value.replace(/^dev[-_]?/i, '');
  return parseVersionParts(normalized);
}

function compareNumericParts(leftParts: number[], rightParts: number[]) {
  const len = Math.max(leftParts.length, rightParts.length);
  for (let i = 0; i < len; i++) {
    const left = leftParts[i] ?? 0;
    const right = rightParts[i] ?? 0;
    if (left > right) return 1;
    if (left < right) return -1;
  }
  return 0;
}

export function compareVersions(a: string | null, b: string | null) {
  const left = normalizeVersion(a);
  const right = normalizeVersion(b);
  const leftIsDev = isDevVersion(left);
  const rightIsDev = isDevVersion(right);

  if (leftIsDev || rightIsDev) {
    if (leftIsDev && !rightIsDev) return -1;
    if (!leftIsDev && rightIsDev) return 1;
    const diff = compareNumericParts(parseDevVersionParts(left), parseDevVersionParts(right));
    if (diff !== 0) return diff;
    return (left || '').localeCompare(right || '');
  }

  if (!left && !right) return 0;
  if (!left) return -1;
  if (!right) return 1;
  return compareNumericParts(parseVersionParts(left), parseVersionParts(right));
}

function load<T>(k: string, fallback: T): T {
  try {
    const v = localStorage.getItem(k);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}

function save(k: string, v: any) {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch {}
}

export type Tab = 'expenses' | 'incomes' | 'savings' | 'reports' | 'subscriptions';
export type ThemeMode = 'light' | 'dark' | 'system';

const systemTheme = (): 'light' | 'dark' => {
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch {
    return 'light';
  }
};
const resolveTheme = (mode: ThemeMode): 'light' | 'dark' => (mode === 'system' ? systemTheme() : mode);
const isThemeMode = (value: unknown): value is ThemeMode => value === 'light' || value === 'dark' || value === 'system';
type ViewMode = 'normal' | 'compact';

export type AccountSession = { id: string; login: string; role: 'admin' | 'user' };

type State = {
  account: AccountSession | null;
  setAccount: (account: AccountSession | null) => void;
  lockError: boolean;
  setLockError: (active: boolean) => void;
  demo: boolean | null;
  demoPin: string | null;
  setRuntimeMode: (demo: boolean, pin: string | null) => void;
  tab: Tab;
  year: number | null;
  // D6: the chosen mode (`themeMode`) and the resolved theme (`theme`, also
  // stored for older builds after a rollback).
  themeMode: ThemeMode;
  theme: 'light' | 'dark';
  // D7: the Settings page is view state, not a persisted `tab`.
  settingsOpen: boolean;
  releaseCheck: { status: 'idle' | 'checking' | 'done' | 'failed'; at: number | null; request: number };
  viewMode: ViewMode;
  searchQuery: string;
  subscriptionView: SubscriptionView;
  subscriptionDetailsId: number | null;
  showGroupTotals: boolean;
  /** Yearly totals and goal count next to the sidebar sections (off by default). */
  showNavTotals: boolean;
  editMode: null | 'order' | 'remove';
  // Month picked on Overview; the Expenses grid focuses that column once, then clears it.
  gridMonthRequest: MonthKey | null;
  // Month shown by the month list below 960 px (plan Phase 8); null = current month. Not persisted.
  listMonth: MonthKey | null;
  setListMonth: (month: MonthKey | null) => void;
  addEntryGroupId: number | null;
  pinSession: boolean;
  financialReady: boolean;
  setFinancialReady: () => void;
  removeSelection: Set<number>;
  groupRemoveSelection: Set<number>;
  modals: {
    add: boolean;
    export: boolean;
    import: boolean;
    addGroup: boolean;
    initiateYear: boolean;
    addSubscription: boolean;
  };
  goalModal: { open: boolean; goalId: number | null };
  migrationNotice: { open: boolean; message: string };
  keyMismatch: boolean;
  appVersion: string | null;
  latestVersion: string | null;
  latestReleaseUrl: string | null;
  releaseChannel: string;
  updateAvailable: boolean;
  setTab: (t: Tab) => void;
  openExpensesMonth: (month: MonthKey) => void;
  openSubscriptions: (id?: number) => void;
  clearGridMonthRequest: () => void;
  setYear: (y: number | null) => void;
  setTheme: (m: 'light' | 'dark') => void;
  setThemeMode: (mode: ThemeMode) => void;
  syncSystemTheme: () => void;
  openSettings: () => void;
  requestReleaseCheck: () => void;
  setReleaseCheck: (status: 'checking' | 'done' | 'failed') => void;
  setViewMode: (mode: ViewMode) => void;
  setSearchQuery: (query: string) => void;
  setSubscriptionView: (view: SubscriptionView) => void;
  setSubscriptionDetailsId: (id: number | null) => void;
  setEditMode: (m: State['editMode']) => void;
  setPinSession: (ok: boolean) => void;
  toggleRemoveId: (id: number) => void;
  toggleRemoveGroupId: (id: number) => void;
  clearRemove: () => void;
  openModal: (k: keyof State['modals']) => void;
  openAddEntry: (groupId?: number | null) => void;
  closeModal: (k: keyof State['modals']) => void;
  openGoalModal: (goalId?: number | null) => void;
  closeGoalModal: () => void;
  setMigrationNotice: (open: boolean, message?: string) => void;
  setKeyMismatch: (active: boolean) => void;
  setAppVersion: (version: string | null) => void;
  setLatestVersion: (version: string | null) => void;
  setLatestReleaseUrl: (url: string | null) => void;
  setReleaseChannel: (channel: string | null) => void;
  setShowGroupTotals: (active: boolean) => void;
  setShowNavTotals: (active: boolean) => void;
};

// Builds before D6 stored only `theme`; their choice becomes the mode.
const storedThemeMode = load<unknown>('themeMode', null);
const initialThemeMode: ThemeMode = isThemeMode(storedThemeMode)
  ? storedThemeMode
  : load<string>('theme', 'light') === 'dark' ? 'dark' : 'light';

export const useAppStore = create<State>((set, get) => ({
  account: null,
  lockError: false,
  setLockError: (lockError) => set({ lockError }),
  setAccount: (account) => {
    get().setPinSession(false);
    set({
      account, lockError: false, year: account ? load<number | null>(`account:${account.id}:year`, null) : null, listMonth: null, settingsOpen: false, searchQuery: '',
      addEntryGroupId: null, removeSelection: new Set(), groupRemoveSelection: new Set(),
      goalModal: { open: false, goalId: null },
      migrationNotice: { open: false, message: '' }, keyMismatch: false,
      modals: { add: false, export: false, import: false, addGroup: false, initiateYear: false, addSubscription: false },
    });
    if (account?.role === 'user') {
      get().setPinSession(true);
      get().setFinancialReady();
    }
  },
  demo: null,
  demoPin: null,
  setRuntimeMode: (demo, demoPin) => set({ demo, demoPin, year: demo ? load<number | null>('demo-year', null) : null, listMonth: null }),
  // D1: always start on Overview ('reports'); the saved tab is kept only for older builds.
  tab: 'reports',
  year: load<number | null>('year', null),
  themeMode: initialThemeMode,
  theme: resolveTheme(initialThemeMode),
  settingsOpen: false,
  releaseCheck: { status: 'idle', at: null, request: 0 },
  viewMode: load<ViewMode>('viewMode', 'normal'),
  searchQuery: '',
  subscriptionView: 'list',
  subscriptionDetailsId: null,
  showGroupTotals: load<boolean>('showGroupTotals', false),
  showNavTotals: load<boolean>('showNavTotals', false),
  editMode: null,
  gridMonthRequest: null,
  listMonth: null,
  addEntryGroupId: null,
  pinSession: false,
  financialReady: false,
  setFinancialReady: () => set({ financialReady: true }),
  removeSelection: new Set<number>(),
  groupRemoveSelection: new Set<number>(),
  modals: {
    add: false,
    export: false,
    import: false,
    addGroup: false,
    initiateYear: false,
    addSubscription: false,
  },
  goalModal: { open: false, goalId: null },
  migrationNotice: { open: false, message: '' },
  keyMismatch: false,
  appVersion: null,
  latestVersion: null,
  latestReleaseUrl: null,
  releaseChannel: 'main',
  updateAvailable: false,

  setTab: (tab) => {
    save('tab', tab);
    set((state) => state.tab === tab
      ? { tab, settingsOpen: false }
      : { tab, settingsOpen: false, searchQuery: '', gridMonthRequest: null, subscriptionDetailsId: null });
  },

  openSubscriptions: (id) => {
    save('tab', 'subscriptions');
    set({
      tab: 'subscriptions', settingsOpen: false, searchQuery: '', editMode: null,
      gridMonthRequest: null, subscriptionView: 'list', subscriptionDetailsId: id ?? null,
    });
  },

  openExpensesMonth: (month) => {
    save('tab', 'expenses');
    set({ tab: 'expenses', settingsOpen: false, searchQuery: '', editMode: null, gridMonthRequest: month });
  },

  clearGridMonthRequest: () => set({ gridMonthRequest: null }),

  setYear: (year) => {
    const { account, demo } = get();
    if (account) save(`account:${account.id}:year`, year);
    else if (demo) save('demo-year', year);
    set((state) => (state.year === year ? { year } : { year, listMonth: null }));
  },

  setListMonth: (listMonth) => set({ listMonth }),

  setTheme: (theme) => get().setThemeMode(theme),

  setThemeMode: (themeMode) => {
    const theme = resolveTheme(themeMode);
    save('themeMode', themeMode);
    save('theme', theme);
    set({ themeMode, theme });
  },

  // Follows the operating system while the mode is "system".
  syncSystemTheme: () => {
    if (get().themeMode !== 'system') return;
    const theme = resolveTheme('system');
    if (theme === get().theme) return;
    save('theme', theme);
    set({ theme });
  },

  openSettings: () => set({ settingsOpen: true, editMode: null, searchQuery: '', removeSelection: new Set(), groupRemoveSelection: new Set() }),

  requestReleaseCheck: () => set((state) => ({ releaseCheck: { ...state.releaseCheck, request: state.releaseCheck.request + 1 } })),

  setReleaseCheck: (status) => set((state) => ({
    releaseCheck: { ...state.releaseCheck, status, at: status === 'done' ? Date.now() : state.releaseCheck.at },
  })),

  setViewMode: (viewMode) => {
    save('viewMode', viewMode);
    set({ viewMode });
  },

  setSearchQuery: (searchQuery) => set({ searchQuery }),
  setSubscriptionView: (subscriptionView) => set({ subscriptionView }),
  setSubscriptionDetailsId: (subscriptionDetailsId) => set({ subscriptionDetailsId }),

  setShowNavTotals: (showNavTotals) => {
    save('showNavTotals', showNavTotals);
    set({ showNavTotals });
  },
  setShowGroupTotals: (showGroupTotals) => {
    save('showGroupTotals', showGroupTotals);
    set({ showGroupTotals });
  },

  setEditMode: (editMode) => set({ editMode }),

  // Unlocking (including a restored session) always opens Overview (plan D1).
  setPinSession: (pinSession) => set((state) => {
    if (!pinSession) return {
      pinSession, financialReady: false, subscriptionView: 'list', subscriptionDetailsId: null,
      modals: { ...state.modals, addSubscription: false },
    };
    return state.pinSession ? { pinSession } : { pinSession, tab: 'reports', settingsOpen: false, searchQuery: '', editMode: null, gridMonthRequest: null };
  }),

  toggleRemoveId: (id) => {
    const s = new Set(get().removeSelection);
    s.has(id) ? s.delete(id) : s.add(id);
    set({ removeSelection: s });
  },

  toggleRemoveGroupId: (id) => {
    const s = new Set(get().groupRemoveSelection);
    s.has(id) ? s.delete(id) : s.add(id);
    set({ groupRemoveSelection: s });
  },

  clearRemove: () => set({ removeSelection: new Set<number>(), groupRemoveSelection: new Set<number>() }),

  openModal: (k) =>
    set({
      modals: {
        ...get().modals,
        [k]: true,
      },
    }),

  openAddEntry: (groupId = null) =>
    set({
      addEntryGroupId: groupId,
      modals: { ...get().modals, add: true },
    }),

  closeModal: (k) =>
    set({
      ...(k === 'add' ? { addEntryGroupId: null } : {}),
      modals: {
        ...get().modals,
        [k]: false,
      },
    }),

  openGoalModal: (goalId = null) =>
    set({
      goalModal: { open: true, goalId: goalId ?? null },
    }),

  closeGoalModal: () =>
    set({
      goalModal: { open: false, goalId: null },
    }),

  setMigrationNotice: (open, message = '') =>
    set({
      migrationNotice: { open, message },
    }),

  setKeyMismatch: (active) => set({ keyMismatch: active }),

  setAppVersion: (version) =>
    set((state) => ({
      appVersion: version,
      updateAvailable: compareVersions(version, state.latestVersion) < 0,
    })),

  setLatestVersion: (version) =>
    set((state) => ({
      latestVersion: version,
      updateAvailable: compareVersions(state.appVersion, version) < 0,
    })),

  setLatestReleaseUrl: (url) => set({ latestReleaseUrl: url }),

  setReleaseChannel: (channel) =>
    set((state) => {
      const normalized = channel ?? 'main';
      if (state.releaseChannel === normalized) {
        return {};
      }
      return {
        releaseChannel: normalized,
        latestVersion: null,
        latestReleaseUrl: null,
        updateAvailable: false,
      };
    }),
}));
