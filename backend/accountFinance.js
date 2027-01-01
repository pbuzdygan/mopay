import { createFinanceRouter } from './financeRoutes.js';
import { legacyOwner } from './ledgerStorage.js';

const ownerFor = account => account.legacy ? legacyOwner : account.id;

export function createAccountFinance(db) {
  const routers = new Map();

  return {
    provision(account) {
      if (!account.legacy) db.prepare('INSERT INTO ledger_owners(id) VALUES (?)').run(account.id);
    },
    remove(account) {
      const ownerId = ownerFor(account);
      db.prepare('DELETE FROM ledger_owners WHERE id = ?').run(ownerId);
      routers.delete(ownerId);
    },
    dispatch(access, keyMismatch) {
      return (req, res, next) => {
        if (req.account.role !== 'user') return res.status(403).json({ error: 'ACCESS_DENIED' });
        const ownerId = ownerFor(req.account);
        let router = routers.get(ownerId);
        if (!router) {
          if (routers.size >= 32) routers.delete(routers.keys().next().value);
          router = createFinanceRouter(db, {
            ownerId, keyMismatch, onExport: access.requireFresh, canContinue: access.isAuthorized,
          });
          routers.set(ownerId, router);
        }
        router(req, res, next);
      };
    },
  };
}
