---
name: dropsite-db
description: Use when a page saves, reads, lists, updates or deletes data with dropsite.db collections and documents, including limits and errors.
---

# Documents with dropsite.db

```js
const votes = dropsite.db.collection("votes");

const doc = await votes.create({ choice: "a" }); // visibility "site"
const mine = await votes.create({ note: "x" }, { visibility: "owner" });
const same = await votes.get(doc.id); // null if missing
const { documents, nextCursor } = await votes.list({ limit: 50 });
const next = await votes.list({ cursor: nextCursor }); // when nextCursor is set
const own = await votes.list({ owner: "me" }); // only my documents
await votes.update(doc.id, { choice: "b", note: null }); // merge patch
await votes.delete(doc.id);
```

A document: `{ id, collection, data, visibility, ownerId, createdAt, updatedAt }`.
With TypeScript: `dropsite.db.collection<Vote>("votes")` types `data`.

## Rules

- Collection names: 1 to 63 characters, lowercase letters, digits, `_` and
  `-`, starting with a letter. A bad name throws at once
  (`invalid_collection_name`). Collections appear with their first document.
- `data` must be a JSON object, at most 256 KiB and 32 levels deep.
- `update` is a JSON Merge Patch: keys set to `null` are removed, nested
  objects merge, everything else replaces. Visibility cannot change.
- `list` returns newest first (`order: "asc"` for oldest first), 50 per page
  by default (1 to 100). There are no queries or filters other than
  `owner: "me"`: filter in the page, or use one collection per purpose.

## Who may do what

| Action            | Who                                                          |
| ----------------- | ------------------------------------------------------------ |
| Read `site` docs  | Anyone who can open the site (anyone on a public site)       |
| Read `owner` docs | Their author and the site owner; to others they do not exist |
| Create            | Signed-in visitors who can use the site                      |
| Update, delete    | The document's author and the site owner                     |

## Limits (defaults; this instance may set others)

10,000 documents and 100 collections per site, 256 KiB per document, 60 writes
per minute per user.

## Errors

Every failure rejects with a `DropsiteError`: `code`, `status`, `message`,
`details`, `requestId`, and `retryAfter` (seconds) on `rate_limited`.

| Code                                                       | Meaning                                          |
| ---------------------------------------------------------- | ------------------------------------------------ |
| `unauthenticated` (401)                                    | Not signed in: call `dropsite.auth.signIn()`.    |
| `not_document_owner` (403)                                 | Only the author or the site owner may change it. |
| `document_too_large` (413)                                 | Over the size limit; `details.max` has it.       |
| `invalid_document` (400)                                   | Not an object, too deep, or a NUL character.     |
| `document_limit_reached`, `collection_limit_reached` (403) | The site is full.                                |
| `rate_limited` (429)                                       | Too many writes; wait `retryAfter` seconds.      |
| `network_error` (status 0)                                 | No answer; reads were already retried twice.     |

Writes are never retried by the SDK, so a create is never saved twice.
