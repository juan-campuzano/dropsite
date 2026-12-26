---
name: dropsite-auth
description: Use when a page needs to know who the visitor is, sign them in or out, or behave differently for signed-in visitors (dropsite.auth).
---

# Signing people in with dropsite.auth

```html
<script src="/_ds/sdk.js"></script>
<script type="module">
  const user = await dropsite.auth.user();
  // { id, name, email, image } or null
</script>
```

| Call                                            | What it does                                                                                  |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `dropsite.auth.user()`                          | The signed-in user, or `null`.                                                                |
| `dropsite.auth.signIn()`                        | Goes to sign-in and comes back to the current page. Never resolves (the page navigates away). |
| `dropsite.auth.signIn({ returnTo: "/notes/" })` | Comes back to another path of the site instead.                                               |
| `dropsite.auth.signOut()`                       | Signs out of this site. Resolves; does not navigate. `auth.user()` is `null` afterwards.      |

## What visibility means for visitors

- `private`: only the owner and invited people (with that verified email)
  can open the site; the edge sends everyone else to sign-in, and a signed-in
  stranger sees a "no access" page.
- `signed-in`: anyone with an account on this dropsite instance.
- `public`: anyone can open the pages and read `site` documents; writing
  still needs a signed-in visitor. Show a "Sign in" button that calls
  `dropsite.auth.signIn()` before any write.

On the first sign-in to a site, the visitor is asked to allow it to know
their name, email and picture and to save data as them. The owner is never
asked.

## Patterns

```js
const user = await dropsite.auth.user();
signInButton.hidden = user !== null;
signInButton.onclick = () => dropsite.auth.signIn();
signOutButton.onclick = async () => {
  await dropsite.auth.signOut();
  location.reload();
};
```

- Never trust data in a document to decide who someone is: use
  `auth.user().id` and compare it with a document's `ownerId`.
- Sessions last days; the SDK refreshes its short-lived token by itself.
