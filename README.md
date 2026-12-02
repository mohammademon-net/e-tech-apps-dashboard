# Social dashboard: backend hosting

A small Node.js (Express) server that serves the dashboard and handles Facebook Login. The App Secret and all access tokens stay on the server. Nothing secret goes in the dashboard page.

## Files

Put them in one folder (and one GitHub repository) like this:

```
server.js
package.json
.env.example
README.md
public/
  index.html      <- the dashboard page
```

The dashboard has your App ID (1479215124372370) pre-filled. That ID is not a secret.

## Environment variables

Set these in your host's dashboard. Never put them in a file you commit.

| Name | What it is |
|---|---|
| `APP_ID` | Your Meta App ID: 1479215124372370 |
| `APP_SECRET` | Meta App Settings, Basic, App Secret. Paste it only into the host's environment settings. |
| `SESSION_SECRET` | A long random string. Generate: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `TOKEN_KEY` | Exactly 64 hex characters. Use the same command to generate one, and keep it separate from `SESSION_SECRET`. If you change it later, stored tokens can't be read and everyone must log in again. |
| `BASE_URL` | Your backend's public address, no trailing slash, e.g. `https://your-app.onrender.com` |
| `GRAPH_VERSION` | Optional. Defaults to `v26.0`, the latest Graph API version when this was written. |
| `DATABASE_URL` | Optional. A Postgres connection string. Strongly recommended on free hosts (see "Keeping logins"). |
| `DATA_DIR` | Optional. Folder for the token file when you don't use Postgres. |

If an App Secret was ever pasted in a chat, email or page, reset it in Meta App Settings, Basic and use the new one.

## Set the Valid OAuth Redirect URI in Facebook

1. Go to developers.facebook.com, My Apps, open **E Tech Apps 1**.
2. Open the Facebook Login settings (under your Facebook Login use case, Customize, Settings; older layouts: Products, Facebook Login, Settings).
3. In **Valid OAuth Redirect URIs** add exactly:
   `https://<backend-domain>/auth/facebook/callback`
   (for example `https://your-app.onrender.com/auth/facebook/callback`). It must match `BASE_URL` plus `/auth/facebook/callback`, character for character.
4. Set Client OAuth Login and Web OAuth Login to Yes, and Enforce HTTPS to Yes if shown. Save changes.
5. In Settings, Basic, add `<backend-domain>` (no https://) under App Domains and save.
6. Make sure the six permissions are added to the use case: pages_show_list, pages_read_engagement, pages_manage_posts, instagram_basic, instagram_content_publish, business_management. While the app is Unpublished, they work for people with a role on the app (Mohammad Emon and Ahmed Ayan are Administrators).

## Deploy on Render (free web service)

1. Create a GitHub repository with the files above (with `index.html` inside `public/`).
2. In Render, click New, then Web Service, and connect the repository.
3. Settings: Runtime **Node**, Build Command `npm install`, Start Command `npm start`, Instance Type **Free**. Choose a service name; the address will be `https://<service-name>.onrender.com`.
4. Under Environment, add `APP_ID`, `APP_SECRET`, `SESSION_SECRET`, `TOKEN_KEY`, and `BASE_URL` (set to your `https://<service-name>.onrender.com` address; if Render gives a different address, use that one).
5. Click Create Web Service. When the deploy finishes, open `https://<service-name>.onrender.com/healthz`. It should show `ok`.
6. Add the Redirect URI in Facebook (section above).
7. Open the address, click **Connect with Facebook**, log in as an admin, approve your Pages, tick the ones to connect.

## Deploy on Railway (alternative)

1. Push the same repository to GitHub.
2. In Railway, New Project, Deploy from GitHub repo, pick the repository.
3. Open the service, Variables, and add the same variables.
4. Settings, Networking, Generate Domain. Set `BASE_URL` to `https://<that-domain>` and let it redeploy.
5. Add the Redirect URI in Facebook, then test as above.

Railway's Free plan gives a small monthly credit and services may sleep when idle. Check Railway's current pricing page before relying on it.

## Keeping logins (important on free hosts)

Free hosts delete local files whenever the service restarts or sleeps (Render's free web service spins down after 15 minutes without traffic). Without a database, the encrypted tokens are lost then and each person must click Connect with Facebook again. To keep them:

- **Render:** create a Render Postgres database, and copy its Internal Database URL into `DATABASE_URL`. Check Render's current limits for free databases first.
- **Railway:** add a Postgres service and set `DATABASE_URL` to its connection string, or attach a Volume at `/data` and set `DATA_DIR=/data`.

The login cookie holds only a random ID, so it survives restarts. The tokens themselves are encrypted with `TOKEN_KEY` before they are stored.

## Run locally (optional)

1. Copy `.env.example` to `.env` and fill in the values. For local testing use `BASE_URL=http://localhost:3000` and add `http://localhost:3000/auth/facebook/callback` to the redirect URIs.
2. `npm install`, then `npm run dev` (Node 20.6 or newer).

## What this backend does not do yet

It logs you in, stores encrypted Page tokens and lists your Pages and linked Instagram accounts. It does not post anything yet. The next step reads the stored tokens (`getPageToken` in `server.js`), runs the one-at-a-time queue on the server, and holds posts scheduled beyond Facebook's 29-day window until their time comes.
