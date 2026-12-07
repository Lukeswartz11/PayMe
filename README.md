# PayMe

The web app to make them pay.

## Security setup (required before the next deploy)

The backend no longer contains a developer password. In Render, add these environment variables before deploying the current version:

```text
DEVELOPER_ACCOUNT_NAME=Luke
DEVELOPER_ACCOUNT_PASSWORD=<a new, unique password of at least 16 characters>
ALLOWED_ORIGINS=https://lukeswartz11.github.io,https://payme-9w80.onrender.com
BACKUP_CRON_SECRET=<a separate long random secret>
HOUSEHOLD_INVITE_CODE=<a private 12+ character code for creating a roommate account>
```

`DEVELOPER_ACCOUNT_PASSWORD` rotates the existing developer account to that new password and invalidates its old sessions. Never put this password in GitHub, source code, or a chat message.

Keep Firebase Realtime Database Rules locked down because only the backend service account should access the database directly:

```json
{ "rules": { ".read": false, ".write": false } }
```

The daily GitHub Actions backup workflow stores up to 30 encrypted-in-transit snapshots at `/backups` in the same Firebase database. In GitHub repository **Settings → Secrets and variables → Actions**, create `BACKUP_CRON_SECRET` with the exact same value used in Render. This protects against accidental app-level deletion; also configure a separate Firebase/Google Cloud export to Cloud Storage for disaster recovery if you store anything irreplaceable.

## Persistent ledger storage

Render's local filesystem is temporary, so use Firebase Realtime Database for the shared ledger. New receipt photos are stored separately from the ledger records so routine reads and writes stay smaller. Older receipts remain readable, and scheduled snapshots include the photos so they can be restored with the ledger. In Firebase, create a Realtime Database and generate a service-account private key in **Project settings → Service accounts**. Add these Render environment variables:

```text
FIREBASE_DATABASE_URL=https://<your-database>.firebaseio.com
FIREBASE_SERVICE_ACCOUNT_JSON=<the complete service-account JSON file, on one line>
```

The backend authenticates directly with this service account. Keep Firebase's database rules locked down and never commit the service-account JSON to the repository. When these variables are set, every ledger write goes to Firebase, so future Render deploys use the same transaction history.
