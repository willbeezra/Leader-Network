# Member password recovery

This change is based on production commit 6331fbb, not the older GitHub main branch.

- `/forgot-password` requests an email; `/reset-password#token=…` chooses a password.
- Both forms are standalone, without third-party scripts. The fragment is removed from browser history after reading it. Reloading requires reopening the email link.
- Public responses do not disclose account existence. A request never changes a password.
- A 256-bit random token is stored only as SHA-256, expires after 30 minutes and is bound to the member, normalized email and authentication version.
- D1 atomically claims the token and updates the password. Reused, expired, stale or concurrently consumed tokens fail.
- New member passwords use native scrypt (N=16384, r=8, p=5; 16 MiB), with a random salt. Existing SHA-256 salted hashes remain readable until voluntarily changed. PINs and administrator credentials are outside this migration.
- New passwords require 15–128 Unicode code points. No bulk reset is performed.
- D1 rate limits work without KV: requests 20/IP and 3/address; confirmations 20/IP and 5/token; profile changes 5/member; administrator assistance 20/admin; logins 60/IP. Windows last 15 minutes.
- Password and email changes increment `members.auth_version`. Password changes revoke old LEADER JWTs, recovery links, SSO browser sessions, pending authorizations, codes and return contexts. Already-created sessions on external partner services remain subject to their own logout/revocation mechanisms.
- Profile changes require the current password and reject impersonation. Administrators with `members.edit` may either request a recovery email or assign a new member password using `PUT /api/admin/members/:id/password`, after confirming their own administrator password. Direct changes require matching new passwords and are audited atomically in `admin_audit_log` and `member_security_events`, without storing credentials in either log. Profile saves remain separate. Direct changes are limited to 10 attempts per administrator and 5 per member per 15 minutes. They work independently of the email-recovery switch.
- Recovery and password-change routes cannot trigger financial background jobs.
- Email requests use the existing Resend configuration, with an idempotency key and one retry for temporary failures. Confirmation mail failure does not undo a successful password change. Security events contain provider IDs and delivery status, never reset tokens or message bodies. Signed Resend webhooks update delivery status.

## Validation

Run `npm run build`, `npm run test:password-recovery`, `npm run test:registration`, `npm run test:historical-imports`, and the existing SSO, permission, tree and email checks. After building, `node tests/password-recovery-runtime.mjs` exercises the actual Worker in workerd with isolated D1 and synthetic accounts. It does not use production credentials or send external emails. `--serve` exposes the synthetic forms on localhost:8788 for UI inspection.

## Deployment and recovery

Apply only `migrations/0155_secure_password_recovery.sql` to the current production schema before publishing this code. It adds columns/tables/triggers and two email templates; it does not rewrite credentials, entitlements, balances or tree placement. Record the migration in `d1_migrations` after verifying the schema. Do not rerun ALTER statements after a partial/uncertain execution without inspecting schema state.

Publish the tested `dist` to the existing Cloudflare Pages project **willbeleader**, branch main, preserving the remote bindings, secrets, compatibility date and nodejs_compat flag. Do not use the legacy `npm run deploy` command (its project target is obsolete). GitHub main is not the current production source.

`system_config.password_recovery_enabled=0` disables public recovery and administrator email requests while leaving the unsafe legacy reset method blocked. Keep the new authentication/version checks active. Do not roll back to a Worker that permits email/PIN-only resets, lacks scrypt verification, or ignores authentication versions after a member has changed their password.

Check `member_security_events` and existing `email_logs` for accepted/failed messages; provider acceptance is distinct from delivered/opened. For an ambiguous send result, retain the same idempotency key within Resend's 24-hour window. A member may request a fresh link after the rate-limit window. Never copy a reset URL into application logs or a support ticket.

The administrator direct-change addition requires no new migration once 0155 is installed. Deploy only the Worker and admin UI changes; do not reapply 0155 or reset any real account during validation.
