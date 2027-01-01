import { useAppStore } from '../../store';
import { Icon } from '../ui';

export function SidebarSession({ onSignOut }: { onSignOut: () => void }) {
  const account = useAppStore(state => state.account);
  const theme = useAppStore(state => state.theme);
  const setTheme = useAppStore(state => state.setTheme);
  const nextTheme = theme === 'dark' ? 'light' : 'dark';
  const themeLabel = nextTheme === 'light' ? 'Switch to light theme' : 'Switch to dark theme';

  return <>
    {account && <div className="sidebar-account"><Icon name="user" /><span>{account.login}</span></div>}
    <div className="sidebar-session-actions">
      <button type="button" className="sidebar-item" title={themeLabel} aria-label={themeLabel} onClick={() => setTheme(nextTheme)}>
        <Icon name={nextTheme === 'light' ? 'sun' : 'moon-stars'} />
      </button>
      <button type="button" className="sidebar-item" title="Sign out" aria-label="Sign out" onClick={onSignOut}>
        <Icon name="logout" />
      </button>
    </div>
  </>;
}
