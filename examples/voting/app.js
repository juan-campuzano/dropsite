// A one-question poll on dropsite: one vote per signed-in person.
//
// Each vote is a document in the `votes` collection with visibility "owner",
// so only its voter and the site owner can read it. A voter finds their own
// vote with `owner: "me"` and changes it in place; the site owner can read
// every vote and sees the totals.

const { auth, db, DropsiteError } = window.dropsite;
const votes = db.collection("votes");
const CHOICES = ["mountains", "beach", "city"];

const $ = (id) => document.getElementById(id);
let me = null;
let myVote = null;

/** Every vote this visitor can read (all of them for the site owner). */
async function readableVotes() {
  const all = [];
  let cursor;
  do {
    const page = await votes.list({ limit: 100, cursor });
    all.push(...page.documents);
    cursor = page.nextCursor;
  } while (cursor);
  return all;
}

function showTotals(all) {
  const counts = Object.fromEntries(CHOICES.map((c) => [c, 0]));
  for (const vote of all) {
    if (vote.data.choice in counts) counts[vote.data.choice] += 1;
  }
  const list = $("totals");
  list.replaceChildren(
    ...CHOICES.map((choice) => {
      const item = document.createElement("li");
      item.dataset.choice = choice;
      item.dataset.count = String(counts[choice]);
      item.textContent = `${choice}: ${counts[choice]}`;
      return item;
    }),
  );
  const others = all.some((vote) => vote.ownerId !== me.id);
  $("results-note").textContent = others
    ? `${all.length} ${all.length === 1 ? "vote" : "votes"} so far.`
    : "Only the site owner sees everyone's votes.";
  $("results").hidden = false;
}

function showChoice() {
  for (const button of document.querySelectorAll("[data-choice]")) {
    if (button.tagName !== "BUTTON") continue;
    button.setAttribute(
      "aria-pressed",
      String(myVote?.data.choice === button.dataset.choice),
    );
  }
  $("status").textContent = myVote
    ? `You voted for ${myVote.data.choice}. Pick another to change your vote.`
    : "Pick one.";
}

async function vote(choice) {
  $("status").textContent = "Saving…";
  try {
    myVote = myVote
      ? await votes.update(myVote.id, { choice })
      : await votes.create({ choice }, { visibility: "owner" });
    showChoice();
    showTotals(await readableVotes());
  } catch (error) {
    $("status").textContent =
      error instanceof DropsiteError && error.code === "rate_limited"
        ? `Too many changes. Try again in ${error.retryAfter ?? 60} seconds.`
        : `Your vote was not saved: ${error.message}`;
  }
}

async function start() {
  me = await auth.user();
  if (!me) {
    $("who").textContent = "Sign in to vote.";
    $("sign-in").hidden = false;
    $("sign-in-button").onclick = () => auth.signIn();
    return;
  }
  $("who").textContent = `Signed in as ${me.name}.`;
  const mine = await votes.list({ owner: "me", limit: 1 });
  myVote = mine.documents[0] ?? null;
  for (const button of document.querySelectorAll("button[data-choice]"))
    button.onclick = () => vote(button.dataset.choice);
  $("ballot").hidden = false;
  showChoice();
  showTotals(await readableVotes());
  document.body.dataset.ready = "true";
}

start().catch((error) => {
  $("who").textContent = `Something went wrong: ${error.message}`;
});
