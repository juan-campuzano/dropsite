# Accounts and sign-in on the API host

Milestone 2 gives people a way to sign in. Sign-in always happens on the API
host, never on a site: sites only ever receive a site session for themselves
(see [site-sign-in.md](site-sign-in.md)).

## Users

There is one set of users per instance. The `Auth` adapter owns them
(`auth-better-auth` in the Docker setup); the registry refers to users by id.

| Field           | Meaning                                                                                               |
| --------------- | ----------------------------------------------------------------------------------------------------- |
| `id`            | Opaque and stable. Users of milestone 1 keep their ids when the instance is upgraded.                 |
| `name`          | Display name, 1 to 100 characters.                                                                    |
| `email`         | Unique, compared case-insensitively, stored lowercased.                                               |
| `emailVerified` | `true` when the instance knows the person controls the email (see [Verified email](#verified-email)). |
| `image`         | Optional picture URL, from an OAuth provider.                                                         |
| `canPublish`    | Whether the user may claim sites (see [Publishers](#publishers)).                                     |

`GET /v1/me` returns the caller with these fields.

## Sign-in methods

| Method                                      | When it is available                                                          |
| ------------------------------------------- | ----------------------------------------------------------------------------- |
| Email and password                          | Always.                                                                       |
| GitHub                                      | When `DROPSITE_GITHUB_CLIENT_ID` and `DROPSITE_GITHUB_CLIENT_SECRET` are set. |
| Google                                      | When `DROPSITE_GOOGLE_CLIENT_ID` and `DROPSITE_GOOGLE_CLIENT_SECRET` are set. |
| Email verification and password reset links | When email delivery is configured (`DROPSITE_SMTP_URL`).                      |

Magic links, passkeys and two-factor authentication are out of scope for
milestone 2.

Passwords are 10 to 128 characters. The adapter stores a slow salted hash
(scrypt or argon2), never the password.

An OAuth sign-in whose provider reports a verified email that matches an
existing user whose own email is verified signs in as that user. An unverified
email on either side never links the two.

## Pages on the API host

The server renders a few plain HTML pages on the API host. They work without
JavaScript, carry `Content-Security-Policy: frame-ancestors 'none'` and
`X-Frame-Options: DENY`, and every form that changes state is a `POST` whose
`Origin` must equal the API origin (`403` otherwise).

| Path              | Purpose                                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------ |
| `/login`          | Sign in. Shows the enabled methods, and a link to `/signup` when sign-up is open.                |
| `/signup`         | Create an account with email and password. `404` when sign-up is closed.                         |
| `/logout`         | Sign out of the platform session (`POST`). Site sessions are not touched.                        |
| `/authorize`      | Step of the site sign-in flow: access check and consent. See [site-sign-in.md](site-sign-in.md). |
| `/device`         | Enter and approve a CLI user code. See [tokens-and-cli-login.md](tokens-and-cli-login.md).       |
| `/verify-email`   | Landing page of an email verification link.                                                      |
| `/reset-password` | Ask for and use a password reset link (only with email delivery).                                |

Pages that need a signed-in user (`/authorize`, `/device`) redirect to
`/login?next=<path and query>` when there is no platform session. `next` is
used only if it is a path on the API host (starts with `/`, not `//`, no
backslash); otherwise the user lands on `/login`'s default page.

The adapter's own routes (form posts, OAuth redirects and callbacks, email
links) live under `/auth/` on the API host. Their paths are the adapter's
business, except the OAuth callback URLs the operator registers with
providers: `<api-origin>/auth/callback/github` and
`<api-origin>/auth/callback/google`.

### Sign-in errors

- A wrong password and an unknown email give the same message
  ("Email or password is incorrect.") and the same status.
- Failed sign-ins are limited to 10 per 15 minutes per email and per client
  IP. Successful sign-ins do not count, so many people behind one address
  (an office, a school) can sign in. Over the limit the page shows that the
  user should wait, and the adapter answers `429`.

## Platform session

- Cookie `ds_session`: `HttpOnly`, `SameSite=Lax`, `Path=/`, no `Domain`
  attribute, so it is sent only to the API host. Over HTTPS it is named
  `__Host-ds_session` and is `Secure`.
- Lifetime: 30 days, extended when used. `POST /logout` ends it.
- The platform session is accepted only by the pages above and the `/auth/`
  routes. The `/v1` API never accepts it: API callers send a bearer token.

## Sign-up

`DROPSITE_SIGNUP` decides who can create an account:

| Value            | Effect                                                                                                    |
| ---------------- | --------------------------------------------------------------------------------------------------------- |
| `open` (default) | Anyone can sign up with email and password or an enabled OAuth provider.                                  |
| `closed`         | Only the operator creates users. OAuth sign-in works only for existing users (matched by verified email). |

Sign-up is open by default because people invited to a private site, and
anyone visiting a `signed-in` site, need an account. Signing up does not let
someone publish (next section).

## Publishers

Only publishers can claim sites. `POST /sites` from a user who is not a
publisher answers `403 publishing_not_allowed`. Everything else (deploying to
sites they own, if they somehow own one, using sites they can access, managing
their own tokens) works for every user.

`DROPSITE_PUBLISHERS` sets who is a publisher:

| Value                | Effect                                                                                                |
| -------------------- | ----------------------------------------------------------------------------------------------------- |
| `approved` (default) | Users the operator creates are publishers. Users who sign up are not, until the operator allows them. |
| `all`                | Every user is a publisher.                                                                            |

With `all`, a user's stored `canPublish` is ignored and `GET /me` reports
`canPublish: true` for everyone.

## Verified email

An email is verified when:

1. an OAuth provider reports it as verified, or
2. the person opened the verification link sent to it (only with email
   delivery), or
3. the operator created the user or ran `users verify-email`.

Only verified emails match a private site's invite list (see
[visibility-and-access.md](visibility-and-access.md)). Without this, anyone
could sign up with someone else's address and open the sites shared with it.
Users with an unverified email can still sign in, use `signed-in` and
`public` sites, and see a note on `/authorize` telling them to verify their
email to reach sites shared with them.

## Email delivery

When `DROPSITE_SMTP_URL` (for example `smtp://user:pass@mail:587`) and
`DROPSITE_MAIL_FROM` are set:

- Signing up with email and password sends a verification link. It expires
  after 24 hours.
- `/reset-password` sends a reset link that expires after 1 hour and can be
  used once. Asking for a reset answers the same way whether or not the email
  belongs to a user.
- No other email is sent in milestone 2. In particular, inviting someone to a
  site sends nothing: the owner shares the link themselves.

Without email delivery, `/reset-password` shows that the operator can reset
passwords, and unverified users stay unverified until the operator verifies
them.

## Admin commands

Milestone 1's `users create` and `users list` keep working. Users now live in
the `Auth` adapter.

| Command                                                          | Effect                                                                                                  |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `users create --email E --name N [--password-stdin]`             | Creates a verified publisher. Without a password the user can sign in only with OAuth until one is set. |
| `users list`                                                     | Lists users with `emailVerified` and `canPublish`.                                                      |
| `users set-password --email E`                                   | Reads a new password from stdin (first line) and sets it. Ends the user's platform sessions.            |
| `users verify-email --email E`                                   | Marks the email verified.                                                                               |
| `users allow-publish --email E` / `users deny-publish --email E` | Sets `canPublish`. Denying does not touch sites the user already owns.                                  |

Passwords are never passed as command-line arguments, so they do not end up
in shell history or process lists.
