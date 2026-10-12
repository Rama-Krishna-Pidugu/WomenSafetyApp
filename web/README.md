# Web bundle (Vercel)

One Vercel project serves everything on one origin:

- `/` - landing page (`index.html`, `landing.css`, `landing.js`; strict CSP, no inline code)
- `/admin-console` - admin console (static, signs in via the API)
- `/t/<code>`, `/track.html?sessionId=...`, `/track/<id>` - public live-tracking pages (no auth, ever)
- `/api/v1/*` - proxied to the backend Lambda (`vercel.json` rewrites), so no CORS

## Deploy
1. Vercel: Add New Project, import this repo.
2. Root Directory: `web`. Framework Preset: Other. Build Command: empty. Output Directory: empty.
3. Deploy. Do not enable Vercel Deployment Protection / password protection on this project (the track links must be public).
4. Set the backend's `PUBLIC_BASE_URL` to the Vercel URL (e.g. `https://aegis.vercel.app`) and redeploy the Lambda, so SMS links point at Vercel.

If the Lambda URL ever changes, edit the two `execute-api...amazonaws.com` destinations in `vercel.json`.

## Re-sync after changing admin files
```
python backend/scripts/sync_web.py          # copies the admin-*.js/css panels (injects Sentry DSN into index.html), syncs track.{html,css,js}
python backend/scripts/sync_web.py --check  # exits 1 on drift (also enforced by pytest)
```
Edit `web/track.{html,css,js}` (source of truth) and `backend/app/static/admin.*`; never edit `web/admin-console/*` by hand. Then commit and push.

## Smoke test (replace $URL)
```
curl -sI $URL/admin-console            # 200, content-security-policy present, cache-control: no-store
curl -sI "$URL/track.html?sessionId=abcdefghijklmnop1234"   # 200 text/html (not a redirect)
curl -sI $URL/track/abcdefghijklmnop1234                    # 200
curl -s  $URL/t/doesnotexist           # 404 "This tracking link is not available"
curl -s  $URL/api/v1/health            # backend health JSON
```
