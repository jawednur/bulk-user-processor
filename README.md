# BU Law Bulk User Processor

A search-first web form for enrollment requests. The requester searches the term's
course list, picks sections, names the roles and pastes the people — and you get one
email with the whole request, validated against the term's tab in your spreadsheet.

Nothing is written back to the spreadsheet. The email carries every field a log row
would have held.

---

## Files

| File | What it is |
|---|---|
| `Code.gs` | All server logic: term discovery, course lookup, user parsing, email |
| `Index.html` | The form (inline CSS/JS, since Apps Script blocks external CDNs) |
| `appsscript.json` | Project manifest (time zone, web app access, OAuth scopes) |

The interface is built from the **Bulk User Processor Prototype** Claude Design file,
on the Bulk Editor UI Kit. The kit's tokens and component classes (`.btn`, `.card`,
`.pill`, `.seg`, `.kbd`, `label.fl`) are inlined at the top of `Index.html` — nothing
is fetched at runtime. The kit's blue brand is overridden to BU red (`#CC0000`), and
the app is pinned to the light theme, both as the prototype specifies.

## Setup

1. Open your spreadsheet → **Extensions → Apps Script**.
2. Delete the starter `Code.gs` contents and paste in this `Code.gs`.
3. **File → + → HTML**, name it exactly `Index` (Apps Script adds `.html`), paste in `Index.html`.
4. Click the gear (**Project Settings**) → tick **Show `appsscript.json` manifest file**,
   then open it and paste in `appsscript.json`.
5. In `Code.gs`, edit the `CONFIG` block at the top:
   - `NOTIFY_EMAIL`: where request emails go.
   - `SPREADSHEET_ID`: leave `''` if you did step 1 (script bound to the sheet).
     If you made a standalone script instead, paste the ID from the sheet's URL:
     `docs.google.com/spreadsheets/d/`**`THIS_PART`**`/edit`.

## Test before deploying

Pick a function from the dropdown in the editor toolbar and click **Run**.
The first run asks you to authorize the script. Output appears in the **Execution log**.

| Function | Checks |
|---|---|
| `TEST_terms()` | Your term tabs are being found and sorted newest-first |
| `TEST_lookup()` | `JD 724`, `LAW-JD-724`, `law jd 724`, `jd724` all resolve to one course |
| `TEST_search()` | The step 2 dropdown returns sensible matches as you type |
| `TEST_parseUsers()` | Usernames, emails, duplicates, and junk are handled correctly |
| `TEST_sendSample()` | **Sends a real email** with two roles in one request |
| `TEST_sendSampleUnverified()` | **Sends a real email** on the "course not in sheet" path |

## Deploy

**Deploy → New deployment → Web app**

- *Execute as:* **Me**
- *Who has access:* **Anyone within Boston University**

Copy the web app URL and share it. Re-deploy (**Manage deployments → edit → New version**)
after any code change, or the URL keeps serving the old version.

> **If this script lives in a personal Google account**, "Anyone within Boston University"
> won't be offered. Use **Anyone with Google account** instead, and note that
> `Session.getActiveUser().getEmail()` returns empty outside your own domain, so the email
> will then show the submitter as `(unknown)`. The `replyTo` is skipped in that case.
>
> This is deliberate. `getEffectiveUser()` would always return an address here, but it is
> the address of whoever *deployed* the app — not the requester. Stamping every request
> with the admin's own address, and pointing Reply-To back at them, is worse than
> admitting we don't know. `(unknown)` is the honest answer.

---

## How it behaves

**Term tabs are auto-detected.** Any tab matching `bu_law_<season>_<year>` shows up
automatically in the term switcher, newest first. Nothing is hardcoded: paste in a new
term tab and it appears on the next load. Tabs that don't match are ignored.

The season part is whatever BU's own semester string says. BU abbreviates — the Spring
2027 page reads `SPRG 2027`, so the scraper produces `bu_law_sprg_2027`. `SEASON_ALIASES`
in `Code.gs` maps those abbreviations to real labels, so `bu_law_sprg_2027` displays as
**Spring 2027**. Covered today:

| Tab spelling | Shows as |
|---|---|
| `fall`, `fa`, `fal` | Fall |
| `spring`, `sprg`, `spr`, `sp` | Spring |
| `summer`, `summ`, `sumr`, `smr`, `su` | Summer |
| `winter`, `wint`, `wntr`, `win`, `wi` | Winter |

A spelling that isn't listed is **still offered** — it just gets labelled from the raw
token (`bu_law_intersession_2027` → "Intersession 2027") and sorts after the four known
seasons within its year. If BU starts using a new abbreviation, add one line to
`SEASON_ALIASES` to give it a proper label and sort position; nothing breaks in the
meantime.

> Because the pattern accepts any word, a tab named like `bu_law_archive_2026` would
> also be offered, as "Archive 2026". Keep non-term tabs off the `bu_law_<word>_<year>`
> shape and they stay ignored.

**Search, not a wizard.** The page opens on a single search box and a term switcher.
Results appear as the requester types — each row shows the course, its program,
credits and section count, with the typed characters underlined in the title. `Enter`
picks the top result; `Esc` clears the box.

All of these find the same course: `JD 724` · `jd724` · `LAW-JD-724` · `law jd 724`.
Part of a title (`contracts`) works too. Typing a full section (`LAW JD 724 A1`)
resolves the course *and* pre-ticks that section. Broad queries are paged, and the list
says "showing 10, keep typing to narrow" so it's clear there's more.

**Sections are on the result row.** Each result lists its sections with meeting days,
time and instructor. Clicking one picks the course and that section in a single step;
picking the row instead opens the request with nothing ticked. Chosen sections show a
✓ back on the results list.

**The request is a panel over the results.** Course, section toggles, roles and notes
all live in one place, so changing an answer never means walking back through steps.

**Closing the panel discards the request.** There is no saved draft: clicking outside
it, the Close button, and `Esc` all clear the course, sections, roles and notes. The
search itself is left alone, so picking a different course is one click. This is
deliberate — a half-built request surviving out of sight is how people end up
submitting something they thought they had abandoned.

**Not in the sheet.** When nothing matches, the empty state offers
**"Use *<what you typed>* anyway"**. That path lets the requester type sections
freehand, and the email arrives subject-prefixed `[UNVERIFIED]` with the raw text they
typed. A *failed* search never offers this — only a search that genuinely returned
nothing.

**Several roles in one request.** Each role is a row with its own paste box; open one,
paste, and it collapses to a count you can reopen. Roles not yet added appear as
**+ Add** buttons, so the same role can't be added twice. One email covers the whole
request, with a separate table and its own copy/paste block per role.

**The paste box tells you what happened.** As you type, the server parses the list and
the row reports the count, plus anything worth knowing: entries it couldn't read,
addresses outside `bu.edu`, and duplicates it dropped — all of them at once, matching
what the email will say.

**Users.** The form asks for BU email addresses. Commas, semicolons, newlines, or
spaces all work as separators. Duplicates are dropped, and
`Jane Doe <jdoe@bu.edu>` takes just the address. The requester only sees a count.
The address-by-address breakdown goes to you in the email, where it's actually
actionable.

**Non-BU addresses are flagged.** A bare `jdoe` is assumed to be `jdoe@bu.edu` and
is *not* flagged, since that's the expected shorthand. But if someone types a full
address on another domain, the email calls it out three times: a red block naming
every offender and their role, a tinted row in the resolved-users table, and their
omission from the copy/paste username list (with a count of what was left out).
Nothing is rejected, so you decide what to do about it.

---

## The email

Built by `buildEmailBodies_` in `Code.gs`, from the "Submission Email" design file.
Top to bottom: a dark header band with the submission ID, timestamp, course code and
a count per role; a status strip — green when the course was verified against the term
tab, amber when it wasn't; the off-domain block if there is one; **copy/paste boxes**
(one username list per role, plus the sections, one per line); the submitter's note;
the resolved-users table (`username → email`, alongside what was actually typed); and
a record block with the submission ID, timestamp, term tab and course input.

Three constraints shape it, and they are easy to break by accident:

- **No `<style>` block, no CSS classes, no media queries.** Gmail strips `<head>`, so
  every rule is an inline `style` attribute and the layout is single-column. Adding a
  stylesheet would look fine in a browser and silently fall apart in the inbox.
- **`esc_` escapes `& < > " '`.** No user data is put inside an attribute today — every
  `style="…"` is built from constants — but the single-quote escape is there so that
  interpolating user text into an attribute later cannot quietly open an injection hole.
- **Gmail clips a message around 102 KB, from the end.** So the copy/paste boxes and
  the note come *before* the long resolved-users table, and that table is capped at
  120 rows (the note says so, and the full list is still in the paste box and in the
  plain-text part). A 200-user request lands near 86 KB.

Every email also carries a plain-text body with the complete, uncapped list.

**Changing the course doesn't cost you the user lists.** Role blocks are independent
of term, course, and sections, so correcting an earlier answer — including switching
term — never makes someone repaste forty addresses. A stale section list *is* cleared
on a course or term change, since sections belong to a course.

**Double-clicks.** An identical request within 5 minutes reuses the first submission
ID and sends no second email. The sent screen says so rather than pretending a second
one went out. "Identical" covers the term, course, sections, roles, user lists, the
note, and whether it was unverified — so going back to fix a note and resending does
send a second email, carrying the correction.

**Names vs. usernames.** A pasted list may mix `Jane Doe <jdoe@bu.edu>`, bare
`jdoe@bu.edu`, and bare `jdoe`. Display-name words are recognised and dropped rather
than turned into accounts (`jane@bu.edu` and `doe@bu.edu` are not real people), and
every word dropped this way is listed in the app and in the email — so if a genuine
username was mistaken for a surname, you can see it and put it on its own line.

**Review before sending.** "Review & send" re-parses every list server-side first, so
the counts and usernames on the review screen are the ones the email will carry, not a
client-side guess. If that re-parse fails, the role is marked "not checked" and sending
is blocked — a count the server never produced is never presented as final. After sending there is one way onward — **"Submit another request"**,
which returns to a clean search with only the term kept.

---

## Maintenance

Each term tab's course index is cached to keep lookups fast. The cache key carries the
tab **name**, its **row and column count**, and a generation counter — so re-importing
a tab, or adding/removing rows, invalidates it immediately. An edit that leaves the tab
exactly the same shape (retitling a course, fixing an instructor) is picked up within
`CONFIG.CACHE_TTL`, which is 10 minutes.

To force it sooner there are three ways, in order of convenience:

1. **Reload course list** — the button offered in the app whenever a search finds
   nothing. This is the one to reach for.
2. **Bulk User Processor → Refresh course cache** in the spreadsheet menu.
3. `clearCourseCache()` from the Apps Script editor.

All three bump the generation counter, which orphans every cached index at once —
including entries for tabs that have since been renamed.

> **Why this matters.** The cache used to be keyed on the tab name alone with a 6-hour
> TTL, and nothing in the UI could clear it. Re-importing a term tab therefore kept
> serving the *previous* import's courses for hours, and the only way to shake it loose
> was to rename the tab. A course genuinely present in the sheet would simply not be
> found, with no indication that anything was stale.

Adding a *new* term tab needs none of that — it has no cache entry yet, so it appears
as soon as the page is reloaded. The cache is per-tab, so a new term never serves
another term's courses.

Sending is subject to your account's daily Gmail quota (100/day on a consumer account,
1,500/day on Workspace).

## Changing things

| Want to… | Do this in `CONFIG` |
|---|---|
| Change who gets the email | `NOTIFY_EMAIL` |
| Add or rename a role | `ROLES` |
| Use a different default domain | `DEFAULT_DOMAIN` |
| Match differently-named term tabs | `TERM_SHEET_PATTERN` |
| Label a new season abbreviation | `SEASON_ALIASES` |
| Change the timestamp's time zone | `TIMEZONE` |

The term tab's columns are read by **name**, not position: `course_id`, `course_number`,
`title`, `program`, `credits`, `section_code`, `section_full`, `days`, `start_time`,
`end_time`, `date_range`, `building`, `room`, `instructors`, `instructor_emails`,
`meeting_tba`. Reordering or adding columns is safe; only `course_id` is required.
