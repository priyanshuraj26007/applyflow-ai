# ApplyFlow: notes for Claude

ApplyFlow is a Chrome extension (`extension/`) with one hosted backend (`backend/`, Node + Express 5 on Vercel, Supabase storage). README.md has the full architecture; this file holds the working rules.

## Build and test

```powershell
cd backend
npm.cmd install
npm.cmd test            # node --test, uses a temp folder, never real data
npm.cmd run build:zip   # required after ANY change in extension/
```

- `build:zip` rebuilds `backend/public/ApplyFlow-extension.zip` and `backend/public/extension.json` (version + fingerprint). A test fails if the extension changed and the zip wasn't rebuilt, so commit the rebuilt zip with the change.
- `extension/config.js` must point at the hosted backend (`https://applyflow-ai-murex.vercel.app`) in every commit. It may be pointed at `http://127.0.0.1:3000` only for local debugging.
- Run the tests before every commit. Don't commit with failing tests.

## Deploy

- Pushing to `main` deploys the backend and website to Vercel automatically (root directory `backend`). Treat a push to `main` as a production release.
- Database changes go in `backend/supabase/migrations/` and are applied with `npx supabase db push --remote` from `backend`. Vercel doesn't apply them, so say in the summary or PR when a migration has to be pushed.
- When the extension changes, bump `version` in `extension/manifest.json` and rebuild the zip.

## Git rules

- Never add a `Co-authored-by` line or any other co-author attribution to commits or PRs.
- Keep one version of ApplyFlow on `main`. Don't create long-lived variant branches or personal copies.
- In a local session, ask before pushing to `main`.
- In a cloud or mobile session, push to a branch and open a PR for the owner to merge. Write the PR description in plain words: what was broken, what changed, and whether the extension changed (meaning the owner has to update their installed copy) or a migration needs pushing.
- Commit messages: one short imperative line saying what was fixed or added, for example "Fix resume upload 503: strip null characters from PDF text".

## The owner's installed extension

The owner's Brave doesn't load `extension/` from this repo. It loads an unzipped release at `C:\Users\Hp\OneDrive\Desktop\ApplyFlow`.

- After an extension change ships, that folder has to be updated in place from the new build. Don't remove and re-add the extension in Brave: that loses the tester ID.
- On the owner's laptop, `update-local.ps1` (repo root) pulls `main` and refreshes that folder. Then the owner clicks reload on `brave://extensions`.
- A cloud session can't reach that folder. Say in the PR that the owner needs to run `update-local.ps1`.

## Never

- Commit `.env`, `backend/data/`, `_backups/` or any API key or token.
- Send a real email in tests or while debugging. Gmail sending is only ever triggered by the user's Send → Confirm.
- Log or print testers' resumes, emails, Groq keys or Gmail tokens.
