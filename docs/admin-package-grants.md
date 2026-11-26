# Administrative package grants

The application includes the production release published on 23 November 2026
(`16b3bfa7-a684-4332-a934-3f04f6d92190`). This synchronization brings the previously
older GitHub application sources up to that release; it does not deploy or change
any member account.

In **Admin → Packages → Attribuer à un membre**, an administrator selects the
member, package, BV amount (including zero), effective date and reason. The server
returns a preview before an idempotent confirmation creates the grant and audit
record atomically.

- Dates are entered in `Indian/Mauritius` and stored in UTC. Calendar durations
  preserve the local time, including month-end and leap-year boundaries.
- Free grants do not charge wallets, generate direct purchase commissions or
  DreamMiles, or schedule subscription billing.
- Zero BV creates no BV event. Positive BV uses the existing idempotent ancestor
  ledger and may contribute to normal qualifications and future network rewards.
- A member waiting for placement retains a pending BV event until placement.
- WBC grants provide their catalogue-defined service rights without fabricating
  prepaid funding. WBC catalogue editing remains read-only.
- Grants are recorded separately from purchases and cannot provide paid upgrade
  credit. Included licences follow the catalogue and require licence permissions.

The API requires the existing administrator authentication and package/member
permissions. Its endpoints are:

```
POST /api/admin/packages/grants/preview
POST /api/admin/packages/grants
GET  /api/admin/packages/grants
```

## Validation

```
npm ci
npm run test:admin-package-grants
npm run test:historical-imports
npm run build
```

The grant suite has 36 tests using synthetic members and local SQLite fixtures;
it never grants access to production members. Desktop and mobile forms were also
checked before publication.

## Database deployment

`0154_admin_package_grants.sql` was already applied to production on 23 November
2026. Check the target database migration ledger before applying any migration.
Historical migrations may contain prerequisites or guards tied to the database
state in which they were originally deployed; do not replay the entire directory
against an existing production database.

The public versions of migrations `0111` and `0139` retain their schema and
safeguards but omit private, one-time correction inputs and a historical shared
credential reset. They do not replay those operations. Member data exports,
production credentials and private operational audit files are not part of this
source synchronization.
