# Visibility and access

## Visibility

Every site has one visibility:

| Visibility          | Pages (edge)       | Sign in to the site and get site tokens | Read documents and files through the API | Write documents and upload files |
| ------------------- | ------------------ | --------------------------------------- | ---------------------------------------- | -------------------------------- |
| `private` (default) | Members only       | Members only                            | Members only                             | Members only                     |
| `signed-in`         | Any signed-in user | Any signed-in user                      | Any signed-in user                       | Any signed-in user               |
| `public`            | Anyone             | Any signed-in user                      | Anyone, without a token                  | Any signed-in user               |

Members of a private site are its owner and the users whose **verified**
email is on its invite list (see [accounts.md](accounts.md#verified-email)).
"Signed-in user" means any user of the instance, verified or not, publisher or
not, who went through the site sign-in flow and consented when asked.

The owner always has full access to their site, whatever its visibility.

### Setting visibility

- `POST /sites` takes an optional `visibility`. Without one, the site is
  `private`. All three values are accepted; any other value is
  `400 invalid_request`.
- `PATCH /sites/{site}` with `{"visibility": "..."}` changes it and answers
  `200` with the site. Only the owner can (`404 site_not_found` for anyone
  else, as in milestone 1). Setting the current value again is a no-op `200`.
- Claiming a name the caller already owns, with a visibility, does **not**
  change the visibility of the existing site: it answers `200` with the site
  as it is. Changing visibility always goes through `PATCH`.

### When a change takes effect

- In the API (site tokens, documents, files): on the next request.
- At the edge: making a site public takes effect on the next request. Making
  it more restricted (`public` to `signed-in` or `private`, or `signed-in` to
  `private`) also takes effect on the next request for visitors without a site
  session. A visitor who already holds a site session may keep loading pages
  until that session's edge window ends (default 1 hour, see
  [site-sign-in.md](site-sign-in.md#site-session-cookie)). The Docker edge
  checks access on every request, so there the change is immediate; edges
  that only verify the cookie's signature (milestone 3) document the window.

## Invites

A private site has an invite list of email addresses. The list exists for
every visibility but only grants access while the site is private.

| Operation                                | Effect                                                                    |
| ---------------------------------------- | ------------------------------------------------------------------------- |
| `GET /sites/{site}/invites`              | `{"invites": [{"email", "createdAt"}]}`, sorted by email.                 |
| `POST /sites/{site}/invites` `{"email"}` | Adds the email. `201` with the invite, or `200` if it was already there.  |
| `DELETE /sites/{site}/invites/{email}`   | Removes it (`{email}` percent-encoded). `204`, or `404 invite_not_found`. |

- Only the owner manages invites. Anyone else gets `404 site_not_found`.
- Emails are trimmed and lowercased before they are stored and compared. An
  email must have one `@`, a non-empty local part, a domain with at least one
  dot, and at most 254 characters (`400 invalid_email`).
- Inviting the owner's own email is accepted and changes nothing about their
  access.
- At most 100 invites per site (`403 invite_limit_reached`,
  `DROPSITE_MAX_INVITES_PER_SITE`).
- Nothing is sent to the invited address. The owner shares the site's URL;
  the invited person signs in or signs up with that email and verifies it.
- Removing an invite takes effect like a visibility change (above).
- Invites belong to the site incarnation: deleting the site deletes them.

## Consent

The first time a user signs in to a site they do not own, `/authorize`
shows a consent screen before anything is shared with the site:

> **my-site** wants to know your name, email and picture, and to save data
> and files as you on this site.
> [Allow] [Cancel]

- Allow records the consent for this user and this site incarnation and goes
  on with the sign-in.
- Cancel ends the sign-in. The user is sent back to the site's
  `/_ds/callback` with `error=access_denied`, which shows a short page with a
  link to the site's root and sets no cookie.
- Owners are never asked about their own sites.
- `GET /consents` lists the sites the caller consented to
  (`{"consents": [{"site", "createdAt"}]}`), and `DELETE /consents/{site}`
  withdraws a consent (`204`, or `404 consent_not_found`). After that, the
  user's site tokens for that site stop working at once (`403
site_access_denied`) and the next sign-in asks again.
- Deleting a site deletes the consents given to it.

Consent matters because, unlike an internal tool behind one identity proxy,
any site on a public instance could otherwise act as any visitor who happens
to be signed in.

## Access check

The server answers "may user U use site S?" the same way everywhere
(`/authorize`, `/_ds/session`, site tokens, edge checks):

1. S exists (current incarnation). Otherwise: no.
2. U is S's owner: yes.
3. U has consented to S. Otherwise: no (the sign-in flow asks).
4. S is `public` or `signed-in`: yes.
5. S is `private` and U's email is verified and on S's invite list: yes.
6. Otherwise: no.

Anonymous visitors (no site session, no token) may read the pages, documents
and files of a `public` site and nothing else.

When the check says no on `/authorize`, the page says the user does not have
access to the site, names the signed-in account, and offers to sign out and
use another account. It does not say whether the site exists. A user with an
unverified email also sees how to verify it.
