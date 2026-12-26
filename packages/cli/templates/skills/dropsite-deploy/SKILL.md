---
name: dropsite-deploy
description: Use when publishing this folder with dropsite, finding the site's URL, or changing who can open the site (visibility and invites).
---

# Deploying with dropsite

## Publish

```sh
dropsite deploy            # this folder, to the site named in dropsite.json
dropsite deploy ./dist     # a build output folder
dropsite deploy --json     # {"site": ..., "url": ..., "files": ..., "uploaded": ...}
```

- stdout is only the URL (or the JSON object); progress and warnings go to
  stderr.
- Only changed files are uploaded. The site switches to the new version in
  one step when everything has arrived; a failed deploy changes nothing.
- Skipped: `.git/`, `node_modules/`, `dropsite.json`, dot files and folders
  (except `.well-known/` at the root), `AGENTS.md` and `CLAUDE.md` at the
  root, symbolic links.
- `index.html` is the home page; `about/index.html` answers `/about/`. A
  `404.html` at the root is shown for missing pages.
- Limits (defaults; the instance may set others): 10 MB per file, 2,000 files,
  50 MB per deploy.

## Who can open the site

| Visibility          | Pages                  | Read data | Write data         |
| ------------------- | ---------------------- | --------- | ------------------ |
| `private` (default) | The owner and invitees | The same  | The same           |
| `signed-in`         | Anyone with an account | The same  | The same           |
| `public`            | Anyone                 | Anyone    | Signed-in visitors |

```sh
dropsite visibility                 # prints the current one
dropsite visibility public          # sets it
dropsite invite ana@example.com ben@example.com
dropsite uninvite ben@example.com
dropsite invites
```

- New sites are private. `dropsite deploy --public` (or
  `--visibility signed-in`) only applies when the deploy claims a new site; an
  existing site keeps its visibility until `dropsite visibility` changes it.
- Invites only matter for private sites. An invitee must sign in with that
  email, verified, and allow the site once.
- Visitors of a non-public site who are not signed in are sent through
  sign-in automatically.

## Errors

Exit code 3 means the CLI is not logged in: run `dropsite login` and relay the
URL and code it prints on stderr to a person, who approves it in a browser.
With `--json`, errors are `{"error": {"code", "message", "details"}}`.
