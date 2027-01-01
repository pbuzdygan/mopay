# Accounts and upgrades

Normal mode uses a password and a six-digit authenticator code. The instance administrator manages account access. Users can view and change their own finances, export their data, manage their authenticator and delete their account. The public demo uses separate sample data and still uses its public access code.

## First administrator

Start MoPay with `APP_ENC_KEY` configured. Run the following in the host terminal. Use your Compose service name and the configured storage UID and GID, which default to `1000:1000`.

```sh
docker compose exec --user 1000:1000 mopay node /app/account-admin.js bootstrap operator-login
```

Open MoPay, choose **I have an activation code**, enter the login and code printed by the command, and choose a password. Scan the QR code in your authenticator app. Use **Enter the setup key manually** to add a time-based account by hand. Verify a six-digit code and save the displayed recovery codes. If the bootstrap code expires before activation, repeat the command with `renew-bootstrap` in place of `bootstrap`.

The administrator uses **User accounts** to create a login and shares the activation code privately with that user. The code expires after 24 hours and can be reissued while the account is pending. Users select their own password and enroll their own authenticator. In **Settings → User management**, the administrator can block access, end sessions or delete a user and their financial data. Deletion requires the administrator’s password and a fresh authenticator code. The list shows the latest recorded sign-in in the browser’s local time. A recovery code can stand in for the authenticator code once. Keep the codes with your password manager or another protected backup.

Serve MoPay and its API at one HTTPS address. To test from the server with a loopback port, open `http://localhost:8010`. Use HTTPS for a LAN address. The sign-in page explains the requirement before sending credentials. Session cookies on production builds are Secure, HttpOnly and SameSite Strict. The loopback development mode uses a local session cookie. Signing out or blocking an account invalidates its session on the server. An account login or recent identity confirmation is required for XLSX export. Authenticator replacement and account deletion require explicit identity confirmation.

A MoPay sign-in belongs to the current tab. Reloading that tab keeps the session while it is valid. Opening MoPay in a fresh tab, including after closing the previous tab, requires signing in again. Some browsers copy the tab’s session data when duplicating or restoring a tab. Use **Sign out** before leaving a shared device to end the session immediately. A successful sign-in replaces the previous session in the same browser profile.

Users can select **Trust this browser for 7 days** when signing in with an authenticator code. On that browser the password is still required, and the seven-day limit runs from the original confirmation. Use **Settings → Account → Forget trusted browsers** to remove trust for all browsers on the account. Password or authenticator changes and administrative session revocation also remove trust. A trusted-browser sign-in still requires fresh identity confirmation for sensitive actions such as XLSX export and account deletion.

## Recover access to an account

| What you lost | What you can do |
| --- | --- |
| Recovery codes, with a working authenticator | Sign in with your password and authenticator code. Open **Settings → Account → Replace authenticator**, confirm your identity, and set up a new authenticator entry. Save the new recovery codes. Any remaining old codes are invalidated. |
| Access to the authenticator, with your password and recovery codes available | Use a recovery code to sign in. In **Settings → Account → Replace authenticator**, confirm with another code if prompted. If you used your last code to sign in, you have five minutes to start and complete the replacement in that session. Save the new codes. |
| The authenticator and all recovery codes, with a browser that still has valid trust | A user can still sign in with their password in that browser until trust expires or is revoked. Replacing the authenticator and exporting XLSX still require fresh identity confirmation. Browser trust is available only to user accounts. |
| The authenticator and all recovery codes, with no active session or trusted browser | Ask the administrator for an **Authenticator** recovery code. You still need your password. An administrator recovering their own account uses the host command below. |
| Your password | Ask the administrator for a **Password** recovery code and confirm the reset with your current authenticator. If you also lost the authenticator, ask the host operator for full recovery. |

Each backup recovery code can be used once. If you already have an active session and one code left, you can also use it to confirm **Replace authenticator** before signing out.

### Issue an account recovery code

From **Settings → User management → Recover account**, select **Authenticator** or **Password** for an active user. Verify the user's identity through a channel you already trust before sharing the code. Confirm with your own password and a fresh authenticator code. The user opens **I have an account recovery code** on the sign-in screen and selects the same recovery mode.

From the host, use the same service name and user ID as for bootstrap:

```sh
docker compose exec --user 1000:1000 mopay node /app/account-admin.js recover-account finance-owner mfa
docker compose exec --user 1000:1000 mopay node /app/account-admin.js recover-account finance-owner password
```

The one-time code expires after 15 minutes. Issuing another code invalidates the previous one. Issuing a code ends existing sessions and removes browser trust. The old credentials can still be used until the reset completes. The account and its ledger are preserved. Replacing the authenticator also replaces the backup recovery codes; a password-only reset keeps the existing authenticator and backup codes.

### Full account reset from the host

Run this command on the host. Replace `operator-login` with the login of the existing administrator or user whose password and authenticator both need to be replaced.

```sh
docker compose exec --user 1000:1000 mopay node /app/account-admin.js recover-account operator-login full
```

For `compose_local_dev.yml`, use the `app` service:

```sh
docker compose -f compose_local_dev.yml exec --user 1000:1000 app node /app/account-admin.js recover-account operator-login full
```

On the MoPay sign-in screen, choose **I have an account recovery code**, select **Password and authenticator**, and enter the one-time code printed by the command. Set a new password, configure the authenticator, and save the new backup codes. The reset preserves the existing account and its ledger. Only a host operator can issue a full reset or recover an administrator.

## Upgrade from the shared PIN

1. Stop the previous MoPay container. Create a consistent backup of its storage and keep the existing `APP_ENC_KEY`. Use a stopped-instance copy of the complete storage directory or SQLite's backup API. Preserve any SQLite sidecars that belong to a stopped-instance copy.
2. Run the 2.2.0 container pointing at the same `DB_FILE`, with the same encryption key. Remove the old `APP_PIN` Compose setting. The administrative bootstrap and activation above can be performed at this point.
3. In the administrator panel, create the user who should own the previous finances. Under **Manage access**, choose **Assign previous ledger** beside that user and confirm your identity. The action works for a pending account or an active account with an empty ledger. Active sessions for the selected user end when the assignment completes.
4. Sign in as that user and verify the previous ledger, savings and subscriptions.

To create the account for the previous ledger from the host terminal, run:

```sh
docker compose exec --user 1000:1000 mopay node /app/account-admin.js claim-legacy finance-owner
```

If you use `compose_local_dev.yml`, add `-f compose_local_dev.yml` after `docker compose` and use the service name `app` in place of `mopay`. If you configured custom storage ownership, use your configured UID and GID.

Keep the pre-upgrade backup until you have verified the move. To roll back, stop the new container and restore the pre-upgrade storage to a separate directory for the old version. Use the original encryption key and the previous version’s PIN configuration there. Preserve the 2.2.0 storage if you need to recover data written after the upgrade.

## Storage, deletion and recovery

Back up the full persistent directory as a consistent snapshot with the service stopped, plus the encryption key in protected storage. Accounts and financial data share the SQLite database at `DB_FILE`. Financial records carry an owner ID, and database constraints prevent records from linking to another user’s records. The same year can exist independently for several users. The process should be the only MoPay server using a storage directory.

The account registry holds password hashes, encrypted authenticator secrets, and hashes of activation and recovery codes. Keep terminal output with activation codes private. The application administrator cannot open users’ financial screens or export their data through MoPay. The host operator controls the underlying files and encryption key and must be trusted with that storage.

Self-service deletion removes the user's active account and its ledger, invalidates its sessions and removes its recovery codes. Backups expire according to the host operator's retention policy. During a restore, account for deletions made after the snapshot before making the instance available again.

If the encryption key changes unexpectedly, restore the previous key and restart. For a deliberate fresh start after key loss, stop the container, preserve the current storage securely, and configure a new empty storage directory. The web UI provides account-level deletion. The database retains a bounded record of administrative and account security events without financial content.
