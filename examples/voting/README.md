# Voting

A one-question poll for a private group: each invited person signs in and
votes once (voting again changes their vote), and the site owner sees the
totals. Plain HTML and JavaScript with the dropsite SDK, no build step.

```sh
dropsite deploy examples/voting --site team-vote     # new sites are private
dropsite invite --site team-vote ben@example.com dee@example.com
```

Open `http://team-vote.apps.localhost:8080/`, sign in and vote. Invitees sign
in with the email you invited and allow the site once.

How it works (see `app.js`):

- Each vote is a document in the `votes` collection with visibility `owner`,
  so only its voter and the site owner can read it.
- A voter finds their own vote with `votes.list({ owner: "me" })` and changes
  it with `votes.update`, so there is one vote per person.
- The site owner can read every vote, so the page shows them the totals.
  Voters see a note instead.

The page keeps one vote per person by updating the existing one; it is an
example, not a ballot box. Someone who calls the API directly could still
create a second document, which the totals would count.

`dropsite deploy` publishes every file in this folder, this README included.
