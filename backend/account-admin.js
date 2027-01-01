import { createAccount, inspectLegacy, issueRecovery, normalizeLogin, openAccounts, recoveryLifetimeMinutes, renewActivation } from './accounts.js';

process.umask(0o077);
const [command, requestedLogin, mode = 'full', ...extra] = process.argv.slice(2);
const login = normalizeLogin(requestedLogin);
const recovery = command === 'recover-account';
const valid = recovery ? ['full', 'mfa', 'password'].includes(mode)
  : ['bootstrap', 'claim-legacy', 'renew-bootstrap'].includes(command) && process.argv.length === 4;
if (!login || extra.length || !valid) {
  console.error('Usage: node account-admin.js <bootstrap|claim-legacy|renew-bootstrap> <login>');
  console.error('       node account-admin.js recover-account <login> [full|mfa|password]');
  process.exitCode = 1;
} else {
  inspectLegacy();
  const db = openAccounts();
  try {
    let activation;
    if (recovery) {
      const account = db.prepare('SELECT id FROM accounts WHERE login = ?').get(login);
      activation = account && issueRecovery(db, account.id, mode);
    } else if (command === 'renew-bootstrap') {
      const account = db.prepare("SELECT * FROM accounts WHERE login = ? AND role = 'admin' AND status = 'pending'").get(login);
      activation = account && renewActivation(db, account);
    } else {
      const legacy = command === 'claim-legacy';
      activation = createAccount(db, login, legacy ? 'user' : 'admin', { bootstrap: !legacy, legacy });
    }
    if (!activation) {
      console.error('Account or legacy database unavailable for this operation.');
      process.exitCode = 1;
    } else if (recovery) {
      console.log(`Login: ${activation.login}\nRecovery mode: ${activation.mode}\nOne-time recovery code (${recoveryLifetimeMinutes} minutes): ${activation.code}`);
    } else {
      console.log(`Login: ${activation.login}\nOne-time activation code (24 hours): ${activation.code}`);
    }
  } finally {
    db.close();
  }
}
