# {{site}} on dropsite

This folder is a static site published with [dropsite](https://github.com/juan-campuzano/dropsite):
`dropsite deploy` uploads it, and it is served at {{url}}. Pages can sign
people in, save JSON documents, upload files, call an AI model and update live
through the dropsite SDK, with no backend of your own.

## Layout

- `index.html` and any other files in this folder are the site. Plain HTML,
  CSS and JavaScript work as they are; a build tool is fine too (deploy its
  output folder with `dropsite deploy ./dist`).
- `dropsite.json` names the site. Not deployed.
- `AGENTS.md`, `CLAUDE.md` (at the root), dot folders such as `.claude/`,
  `.git/` and `node_modules/` are not deployed.

## Commands

```sh
dropsite deploy                       # publish this folder; prints the URL
dropsite visibility                   # private (default), signed-in or public
dropsite visibility public            # change it
dropsite invite friend@example.com    # who may open a private site
dropsite invites                      # list them
dropsite ai enable                    # let pages call the instance's AI model
dropsite ai usage                     # tokens used today
dropsite whoami                       # who the CLI is logged in as
```

Every command takes `--json` for one JSON object on stdout. Exit codes: 0
success, 1 failure, 2 usage, 3 not logged in (run `dropsite login`; it prints a
URL and a code for a person to approve in a browser).

## The SDK in a few lines

```html
<script src="/_ds/sdk.js"></script>
<script type="module">
  const user = await dropsite.auth.user(); // null when not signed in
  if (!user) await dropsite.auth.signIn(); // goes to sign-in and back here

  const votes = dropsite.db.collection("votes");
  await votes.create({ choice: "a" });
  const { documents } = await votes.list({ limit: 50 });

  const file = await dropsite.files.upload(input.files[0]);
  img.src = file.url;

  // After `dropsite ai enable`; only for signed-in visitors.
  for await (const text of dropsite.ai.chat([{ role: "user", content: "Hi" }]))
    output.textContent += text;

  // Live updates, also for signed-in visitors.
  votes.subscribe({ onCreate: (doc) => show(doc) });
  const cursors = dropsite.realtime.channel("cursors");
  cursors.subscribe(({ data, from }) => move(from.name, data));
  await cursors.publish({ x: 1, y: 2 });
</script>
```

All methods return promises and reject with a `DropsiteError` (`code`,
`status`, `message`, `details`). Details are in the skills:

- [.claude/skills/dropsite-deploy/SKILL.md](.claude/skills/dropsite-deploy/SKILL.md): deploying, URL, visibility, invites
- [.claude/skills/dropsite-auth/SKILL.md](.claude/skills/dropsite-auth/SKILL.md): signing people in
- [.claude/skills/dropsite-db/SKILL.md](.claude/skills/dropsite-db/SKILL.md): documents
- [.claude/skills/dropsite-files/SKILL.md](.claude/skills/dropsite-files/SKILL.md): user files
- [.claude/skills/dropsite-ai/SKILL.md](.claude/skills/dropsite-ai/SKILL.md): calling an AI model
- [.claude/skills/dropsite-realtime/SKILL.md](.claude/skills/dropsite-realtime/SKILL.md): live updates and channels

## Limits (defaults; this instance may set others)

- Deploys: 10 MB per file, 2,000 files and 50 MB per deploy.
- Documents: 256 KiB each, 10,000 per site, 100 collections, 60 writes per
  minute per user.
- User files: 10 MiB each, 200 MiB and 5,000 files per site.

The SDK reads the instance's real document and upload limits from the
session (`/_ds/session` answers `limits`).

## Rules

- There is no backend: everything runs in the browser. Do not put secrets
  (API keys, passwords) in pages, documents or files; anyone who can open the
  site can read them.
- Documents with visibility `site` are readable by everyone who can open the
  site. Use `{ visibility: "owner" }` for data only its author and the site
  owner may read.
- Paths under `/_ds/` are reserved for dropsite. Do not create a `_ds` folder.
- Check `await dropsite.auth.user()` before writing: writes need a signed-in
  visitor, even on a public site.
