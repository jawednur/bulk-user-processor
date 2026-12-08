/**
 * BU Law Bulk User Processor
 * ---------------------------------------------------------------------------
 * A one-question-at-a-time web form that collects an enrollment request
 * (term -> course -> sections -> role -> users) and emails the complete,
 * validated request to a single recipient. Nothing is written back to the
 * spreadsheet; the email itself carries every field a log row would hold.
 *
 * The term answer selects which tab of the spreadsheet to read. Each term tab
 * holds one row per section with these columns (order-independent):
 *   program, course_id, course_number, title, credits, semester, section_code,
 *   section_full, date_range, days, start_time, end_time, section_credits,
 *   instructors, instructor_emails, instructor_profiles, building, room,
 *   meeting_tba, description
 */

// ===========================================================================
// CONFIG: the only block you should need to edit.
// ===========================================================================
åconst CONFIG = {
  // '' when the script is bound to the spreadsheet (Extensions > Apps Script).
  // Otherwise paste the spreadsheet ID from its URL:
  //   docs.google.com/spreadsheets/d/<THIS PART>/edit
  SPREADSHEET_ID: '',

  // Where the request emails go.
  NOTIFY_EMAIL: 'nurjawed@gmail.com',

  // Which tabs count as term tabs: bu_law_<season>_<year>.
  //   bu_law_fall_2026, bu_law_sprg_2027, bu_law_summ_2027, ...
  // The season token is whatever BU's own semester string uses, so this
  // deliberately accepts ANY word rather than a fixed list — the scraper
  // builds the name straight from that string. SEASON_ALIASES below turns
  // it into a display label; a token that isn't in there still shows up.
  // Digits are allowed after the first letter because BU splits summer into
  // numbered sessions (SUM1 / SUM2), which slugify to bu_law_sum1_2027.
  TERM_SHEET_PATTERN: /^bu_law_([a-z][a-z0-9]*)_(\d{4})$/i,

  // Bare usernames get this domain appended.
  DEFAULT_DOMAIN: 'bu.edu',

  // The roles offered in step 4.
  ROLES: ['Student', 'Instructor', 'Course Builder'],

  // Title shown in the browser tab and email footer.
  APP_TITLE: 'BU Law Bulk User Processor',

  // Time zone used for the timestamp in the email. '' = the project's own.
  TIMEZONE: 'America/New_York',

  // Course index cache lifetime, seconds (max 21600 = 6 h).
  // Deliberately short. The cache key also carries the tab's row/column count
  // and a generation counter, so a re-import or a manual refresh is picked up
  // at once — but an edit that leaves the tab the same shape (a retitled
  // course, a corrected instructor) is only caught by this expiry.
  CACHE_TTL: 600,
};

// Chronological within a calendar year. Winter is BU's January intersession,
// so it comes FIRST, not last — ranking it above fall would make a two-week
// intersession tab the default term in the picker.
const SEASON_RANK = { winter: 1, spring: 2, summer: 3, fall: 4 };

// BU writes the semester as e.g. "FALL 2026" / "SPRG 2027", and the scraper
// slugifies that verbatim, so the tab's season token is an abbreviation we do
// not control. Map the ones BU uses onto a canonical season; anything not
// listed still appears in the picker, just labelled from the raw token.
// Add a line here if BU starts using a spelling that isn't covered.
const SEASON_ALIASES = {
  fall: 'fall', fa: 'fall', fal: 'fall',
  spring: 'spring', sprg: 'spring', spr: 'spring', sp: 'spring',
  summer: 'summer', summ: 'summer', sumr: 'summer', sum: 'summer',
  smr: 'summer', su: 'summer',
  winter: 'winter', wint: 'winter', wntr: 'winter', win: 'winter', wi: 'winter',
};

/**
 * Split a season token into its word and any trailing session number:
 * "sum1" -> {word: 'sum', session: 1}, "sprg" -> {word: 'sprg', session: 0}.
 */
function splitSeasonToken_(token) {
  const m = /^([a-z]+)(\d*)$/i.exec(String(token || ''));
  if (!m) return { word: String(token || '').toLowerCase(), session: 0 };
  return { word: m[1].toLowerCase(), session: m[2] ? Number(m[2]) : 0 };
}

/** Tab season token -> canonical season, or '' when we do not recognise it. */
function canonicalSeason_(token) {
  return SEASON_ALIASES[splitSeasonToken_(token).word] || '';
}

/**
 * "sprg"/2027 -> "Spring 2027"; "sum2"/2027 -> "Summer 2 2027".
 * Unknown tokens get title-cased as-is rather than being hidden.
 */
function termLabel_(token, year) {
  const parts = splitSeasonToken_(token);
  const season = SEASON_ALIASES[parts.word] || '';
  const word = season
    ? season.charAt(0).toUpperCase() + season.slice(1)
    : parts.word.charAt(0).toUpperCase() + parts.word.slice(1);
  return word + (parts.session ? ' ' + parts.session : '') + ' ' + year;
}

// ===========================================================================
// Web app entry point
// ===========================================================================

function doGet() {
  return HtmlService.createTemplateFromFile('Index')
    .evaluate()
    .setTitle(CONFIG.APP_TITLE)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/** Lets Index.html pull in shared config without hardcoding it twice. */
function getBootstrap() {
  return {
    title: CONFIG.APP_TITLE,
    roles: CONFIG.ROLES,
    domain: CONFIG.DEFAULT_DOMAIN,
    submitter: getSubmitterEmail_(),
    notify: CONFIG.NOTIFY_EMAIL,
  };
}

// ===========================================================================
// Step 1: terms
// ===========================================================================

/**
 * Every tab whose name matches TERM_SHEET_PATTERN, newest first.
 * New term tabs show up automatically; nothing is hardcoded.
 * @return {Array<{sheet: string, label: string, season: string, year: number}>}
 */
function getTerms() {
  const sheets = getSpreadsheet_().getSheets();
  const terms = [];

  sheets.forEach(function (sheet) {
    const name = sheet.getName();
    const m = CONFIG.TERM_SHEET_PATTERN.exec(name);
    if (!m) return;
    const token = m[1].toLowerCase();
    const year = Number(m[2]);
    terms.push({
      sheet: name,
      // Canonical where we recognise it, raw otherwise — so an unfamiliar
      // spelling is still offered rather than silently dropped.
      season: canonicalSeason_(token) || splitSeasonToken_(token).word,
      seasonToken: token,
      session: splitSeasonToken_(token).session,
      year: year,
      label: termLabel_(token, year),
    });
  });

  terms.sort(function (a, b) {
    if (a.year !== b.year) return b.year - a.year;
    const ra = SEASON_RANK[a.season] || 0, rb = SEASON_RANK[b.season] || 0;
    if (ra !== rb) return rb - ra;
    // Within one season, later sessions first (Summer 2 before Summer 1).
    if (a.session !== b.session) return b.session - a.session;
    // Unranked seasons: keep them in a stable, predictable order.
    return a.sheet < b.sheet ? -1 : (a.sheet > b.sheet ? 1 : 0);
  });

  return terms;
}

// ===========================================================================
// Step 2: course lookup
// ===========================================================================

/**
 * Resolve whatever the user typed against one term tab.
 *
 * Accepts any of: "JD 720", "jd-720", "LAW JD 720", "LAW-JD-720", "jd720",
 * a full section string ("LAW JD 720 A1"), or a partial code / title fragment.
 *
 * @param {string} sheetName Term tab name, e.g. 'bu_law_fall_2026'.
 * @param {string} rawInput  What the user typed.
 * @return {{status: string, course: (Object|null), candidates: Array,
 *           preselect: (string|null), truncated: boolean, query: string,
 *           sheet: string}}
 *   status is 'found' | 'ambiguous' | 'notfound'.
 */
function lookupCourse(sheetName, rawInput) {
  const query = String(rawInput == null ? '' : rawInput).trim();
  const result = {
    status: 'notfound',
    course: null,
    candidates: [],
    preselect: null,
    truncated: false,
    query: query,
    sheet: sheetName,
  };
  if (!query) return result;

  const index = getCourseIndex_(sheetName);
  const keys = candidateKeys_(query);

  // 1. Exact course code match.
  for (let i = 0; i < keys.length; i++) {
    const hit = index.byKey[keys[i]];
    if (hit) {
      result.status = 'found';
      result.course = index.courses[hit];
      return result;
    }
  }

  // 2. Full section string ("LAW JD 720 A1"): resolve the course, preselect it.
  const n = norm_(query);
  for (let c = 0; c < index.courses.length; c++) {
    const course = index.courses[c];
    for (let s = 0; s < course.sections.length; s++) {
      if (norm_(course.sections[s].section_full) === n) {
        result.status = 'found';
        result.course = course;
        result.preselect = course.sections[s].section_full;
        return result;
      }
    }
  }

  // 3. Partial code match -> let the user pick.
  const seen = {};
  const matches = [];
  index.courses.forEach(function (course) {
    const hitCode = keys.some(function (k) {
      return k.length >= 2 && course.key.indexOf(k) !== -1;
    });
    if (hitCode && !seen[course.course_id]) {
      seen[course.course_id] = true;
      matches.push(course);
    }
  });

  // 4. Nothing by code, so try the title in case they typed a course name.
  if (!matches.length && /[a-z]{3}/i.test(query)) {
    const needle = query.toUpperCase();
    index.courses.forEach(function (course) {
      if (String(course.title).toUpperCase().indexOf(needle) !== -1 && !seen[course.course_id]) {
        seen[course.course_id] = true;
        matches.push(course);
      }
    });
  }

  if (matches.length === 1) {
    result.status = 'found';
    result.course = matches[0];
    return result;
  }

  if (matches.length > 1) {
    result.status = 'ambiguous';
    result.truncated = matches.length > 25;
    // Rank exactly as the dropdown does before truncating to 25. These used to
    // disagree: for "tor" the dropdown put Torts first while pressing Enter
    // listed it ninth, and a broader prefix could push the obvious answer off
    // the end of the list entirely.
    const rank = {};
    searchCourses(sheetName, query, matches.length).results.forEach(function (r, i) {
      rank[r.course_id] = i;
    });
    matches.sort(function (a, b) {
      const ra = rank[a.course_id] === undefined ? 1e9 : rank[a.course_id];
      const rb = rank[b.course_id] === undefined ? 1e9 : rank[b.course_id];
      return ra - rb;
    });
    result.candidates = matches.slice(0, 25).map(function (c) {
      return {
        course_id: c.course_id,
        course_number: c.course_number,
        title: c.title,
        program: c.program,
        credits: c.credits,
        sectionCount: c.sections.length,
      };
    });
  }

  return result;
}

/**
 * Ranked live-search for the step 2 dropdown. Called on every keystroke
 * (debounced client-side), so it leans on the cached course index.
 *
 * Ranking, best first: exact section > section prefix > exact code >
 * code prefix > code contains > title prefix > title contains.
 *
 * @param {string} sheetName Term tab name.
 * @param {string} rawInput  Partial input, e.g. 'jd 7'.
 * @param {number=} limit    Max rows to return (default 10).
 * @return {{query: string, sheet: string, total: number, results: Array<Object>}}
 */
function searchCourses(sheetName, rawInput, limit) {
  const q = String(rawInput == null ? '' : rawInput).trim();
  const out = { query: q, sheet: sheetName, total: 0, results: [] };
  if (!q) return out;

  const index = getCourseIndex_(sheetName);
  const keys = candidateKeys_(q);
  const n = norm_(q);
  const upper = q.toUpperCase();
  const scored = [];

  index.courses.forEach(function (c) {
    let score = 99;
    let preselect = null;

    // Did they type a whole section, or the start of one?
    for (let i = 0; i < c.sections.length; i++) {
      const sn = norm_(c.sections[i].section_full);
      if (!sn) continue;
      if (n && sn === n) { score = 0; preselect = c.sections[i].section_full; break; }
      if (n && n.length >= 5 && sn.indexOf(n) === 0 && score > 1) {
        score = 1;
        preselect = c.sections[i].section_full;
      }
    }

    keys.forEach(function (k) {
      if (!k) return;
      if (c.key === k) score = Math.min(score, 2);
      else if (c.key.indexOf(k) === 0) score = Math.min(score, 3);
      else if (k.length >= 2 && c.key.indexOf(k) !== -1) score = Math.min(score, 4);
    });

    if (score === 99 && upper.length >= 2) {
      const t = String(c.title).toUpperCase();
      // A 2-letter query may PREFIX a title ("to" -> "Torts"); requiring 3
      // meant the first keystrokes of a title search showed nothing at all.
      // The contains branch still needs 3, or "an"/"in" would match everything.
      if (t.indexOf(upper) === 0) score = 5;
      else if (upper.length >= 3 && t.indexOf(upper) !== -1) score = 6;
    }

    if (score < 99) scored.push({ score: score, c: c, preselect: preselect });
  });

  scored.sort(function (a, b) {
    if (a.score !== b.score) return a.score - b.score;
    return a.c.course_id < b.c.course_id ? -1 : (a.c.course_id > b.c.course_id ? 1 : 0);
  });

  out.total = scored.length;
  out.results = scored.slice(0, limit || 10).map(function (x) {
    return {
      course_id: x.c.course_id,
      course_number: x.c.course_number,
      title: x.c.title,
      program: x.c.program,
      credits: x.c.credits,
      sectionCount: x.c.sections.length,
      preselect: x.preselect,
      // Section summaries, so the results list can offer section links directly.
      // Additive: nothing existing reads this, and the index is already in memory.
      sections: x.c.sections.map(function (s) {
        const when = s.meeting_tba ? 'TBA' : joinTime_(s.start_time, s.end_time);
        return {
          section_code: s.section_code,
          section_full: s.section_full,
          meta: [s.days, when, s.instructors].filter(Boolean).join(' · '),
        };
      }),
    };
  });
  return out;
}

/** Fetch one course by its exact course_id (used after an ambiguous pick). */
function getCourseById(sheetName, courseId) {
  const index = getCourseIndex_(sheetName);
  const pos = index.byKey[norm_(courseId)];
  return pos === undefined ? null : index.courses[pos];
}

// ===========================================================================
// Step 5: user list parsing
// ===========================================================================

/**
 * Turn a pasted blob into resolved @bu.edu addresses.
 * Splits on commas, semicolons, newlines and whitespace. Bare usernames get
 * CONFIG.DEFAULT_DOMAIN appended. Non-BU domains are flagged, not rejected.
 *
 * @param {string} raw
 * @return {{users: Array<Object>, invalid: Array<Object>,
 *           duplicates: Array<string>, foreign: Array<Object>, count: number}}
 *   Each user carries foreign:true when they typed a full address on some other
 *   domain. Bare usernames are assumed to be @bu.edu and are never flagged.
 */
function parseUsers(raw) {
  const text = String(raw == null ? '' : raw);
  const out = { users: [], invalid: [], duplicates: [], foreign: [], ignored: [], count: 0 };
  const seen = {};

  const tokens = [];
  text.split(/\r?\n/).forEach(function (line) {
    // "Jane Doe <jdoe@bu.edu>" / "Doe, Jane <a@bu.edu>; Smith, Bob <b@bu.edu>":
    // swallow the display name TOGETHER with its bracketed address, so the name
    // words can't be read as usernames. The name run may contain commas (the
    // "Last, First" form), so anything with an "@" in it that got caught up in
    // the run is put back — it belongs to a different recipient.
    // Previously this branch returned early, which silently discarded every
    // other recipient on a line that contained any bracketed address.
    // The bracketed address is put back inline rather than collected up front,
    // so the resolved list comes out in the order it was pasted.
    const rest = line.replace(/([^<>;|]*)<([^<>]+)>/g, function (m, name, addr) {
      const spilled = name.split(/\s+/).filter(function (w) {
        return w.indexOf('@') !== -1;
      });
      return ' , ' + spilled.concat([addr]).join(' , ') + ' , ';
    });

    // What's left: , ; | separate people; whitespace separates the parts of one
    // person. BU usernames are lowercase, so a lone Titlecase word on a line
    // that also carries a real address is a surname, not an account.
    const lineHasEmail = rest.indexOf('@') !== -1;
    rest.split(/[,;|]+/).forEach(function (segment) {
      const parts = segment.split(/\s+/).filter(Boolean);
      if (!parts.length) return;

      const emails = parts.filter(function (p) { return p.indexOf('@') !== -1; });
      if (emails.length) {
        // "Jane Doe jdoe@bu.edu" — the bare words are the display name.
        parts.forEach(function (p) {
          if (p.indexOf('@') === -1) out.ignored.push(p);
        });
        emails.forEach(function (e) { tokens.push(e); });
        return;
      }

      parts.forEach(function (p) {
        if (lineHasEmail && /^[A-Z][a-z]+\.?$/.test(p)) {
          out.ignored.push(p);
          return;
        }
        tokens.push(p);
      });
    });
  });

  tokens.forEach(function (token) {
    let t = token.trim();
    if (!t) return;
    // Strip wrapping punctuation from both ends. Smart quotes belong here too:
    // pasting from Word turns 'jdoe@bu.edu' into a curly-quoted token whose
    // domain reads "bu.edu”", which used to be flagged as an off-domain address
    // and then dropped from the very username list this email exists to produce.
    // A leading "." was also missed while a trailing one was stripped.
    t = t.replace(/^mailto:/i, '')
         .replace(/^[<("'‘“«.]+|[>)"'’”».,;:]+$/g, '')
         .trim();
    if (!t) return;

    let email = '';
    let note = '';
    let foreign = false;

    if (t.indexOf('@') !== -1) {
      email = t.toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(email)) {
        out.invalid.push({ raw: token, reason: 'not a valid email address' });
        return;
      }
      const domain = email.split('@')[1];
      if (domain !== CONFIG.DEFAULT_DOMAIN.toLowerCase()) {
        // Someone typed a full address on another domain. Keep it, but make it
        // impossible to miss in the email.
        foreign = true;
        note = 'NOT @' + CONFIG.DEFAULT_DOMAIN;
      }
    } else {
      if (!/^[a-z0-9][a-z0-9._-]*$/i.test(t)) {
        out.invalid.push({ raw: token, reason: 'not a valid username' });
        return;
      }
      // Bare username: assume the default domain. Expected, so it isn't flagged.
      email = t.toLowerCase() + '@' + CONFIG.DEFAULT_DOMAIN.toLowerCase();
    }

    if (seen[email]) {
      out.duplicates.push(token.trim());
      return;
    }
    seen[email] = true;
    const user = {
      raw: token.trim(),
      email: email,
      username: email.split('@')[0],
      note: note,
      foreign: foreign,
    };
    out.users.push(user);
    if (foreign) out.foreign.push(user);
  });

  // Name words are reported rather than dropped in silence, so a paste that
  // loses someone is visible in the email instead of just producing a low count.
  const seenIgnored = {};
  out.ignored = out.ignored.filter(function (w) {
    if (seenIgnored[w]) return false;
    seenIgnored[w] = true;
    return true;
  });

  out.count = out.users.length;
  return out;
}

// ===========================================================================
// Submit
// ===========================================================================

/**
 * Validate everything server-side, then send the request email.
 *
 * @param {{term: string, courseInput: string, courseId: string,
 *          unverified: boolean, sections: Array<string>,
 *          sectionsText: string, role: string, usersRaw: string,
 *          notes: string, submitterFallback: string}} payload
 * @return {{ok: boolean, submissionId: string, count: number,
 *           sentTo: string, duplicate: boolean}}
 */
function submitRequest(payload) {
  payload = payload || {};

  // --- validate term -------------------------------------------------------
  const terms = getTerms();
  const term = terms.filter(function (t) { return t.sheet === payload.term; })[0];
  if (!term) throw new Error('Unknown term "' + payload.term + '". Reload the form and try again.');

  // --- roles + their user lists --------------------------------------------
  // One request can carry several roles for the same course, each with its own
  // list. A single {role, usersRaw} pair is still accepted.
  const rawBlocks = (payload.blocks && payload.blocks.length)
    ? payload.blocks
    : [{ role: payload.role, usersRaw: payload.usersRaw }];

  const blocks = [];
  let totalUsers = 0;
  rawBlocks.forEach(function (b) {
    const role = CONFIG.ROLES.filter(function (r) { return r === (b && b.role); })[0];
    if (!role) throw new Error('Pick a role before submitting.');
    if (blocks.some(function (x) { return x.role === role; })) {
      throw new Error('"' + role + '" was added twice. Combine those users into one entry.');
    }
    const parsed = parseUsers(b.usersRaw);
    if (!parsed.count) throw new Error('No valid users found for ' + role + '.');
    blocks.push({ role: role, users: parsed });
    totalUsers += parsed.count;
  });
  if (!blocks.length) throw new Error('Add at least one role and its users.');

  // --- course + sections ---------------------------------------------------
  const unverified = payload.unverified === true;
  let course;
  let sections;

  if (unverified) {
    const typed = String(payload.courseInput || '').trim();
    if (!typed) throw new Error('Enter a course ID before submitting.');
    course = {
      course_id: typed,
      course_number: '',
      title: '(not found in ' + term.sheet + ')',
      program: '',
      credits: '',
    };
    sections = String(payload.sectionsText || '')
      .split(/[\r\n,;]+/)
      .map(function (s) { return s.trim(); })
      .filter(function (s) { return s; })
      .map(function (s) { return { section_full: s }; });
  } else {
    course = getCourseById(payload.term, payload.courseId);
    if (!course) {
      throw new Error('Course "' + payload.courseId + '" is no longer in ' + term.sheet +
        '. Reload the form and look it up again.');
    }
    // Prefer the row indices the client tracked. A course can carry two rows
    // with the SAME section_full (one section that meets on two patterns —
    // LAW JD 892 F1 does exactly this), so matching by string turns one ticked
    // box into two submitted sections. Indices are unambiguous; the string
    // match stays as a fallback for older clients.
    const idx = payload.sectionIdx;
    if (idx && idx.length) {
      const want = {};
      idx.forEach(function (i) { want[Number(i)] = true; });
      sections = course.sections.filter(function (s, i) { return want[i]; });
    } else {
      const wanted = {};
      (payload.sections || []).forEach(function (s) { wanted[norm_(s)] = true; });
      const takenS = {};
      sections = course.sections.filter(function (s) {
        const k = norm_(s.section_full);
        if (!wanted[k] || takenS[k]) return false;
        takenS[k] = true;
        return true;
      });
    }
  }

  // Both paths need at least one section; the unverified branch used to skip
  // this check, so a hand-typed request could go out with none at all.
  if (!sections.length) {
    throw new Error(unverified
      ? 'List at least one section before submitting.'
      : 'Select at least one section.');
  }

  // --- de-dupe accidental double clicks ------------------------------------
  const cache = CacheService.getScriptCache();
  // Everything that changes what the email SAYS belongs in the fingerprint.
  // Leaving notes out meant that correcting a note and resending inside the
  // 300 s window was swallowed as a duplicate and the correction never sent.
  const fingerprint = 'sub_' + md5_(JSON.stringify({
    t: payload.term, c: course.course_id,
    s: sections.map(function (s) { return s.section_full; }),
    b: blocks.map(function (b) {
      return { r: b.role, u: b.users.users.map(function (u) { return u.email; }) };
    }),
    n: String(payload.notes || '').trim(),
    v: unverified,
  }));
  const prior = cache.get(fingerprint);
  if (prior) {
    return { ok: true, submissionId: prior, count: totalUsers,
             sentTo: CONFIG.NOTIFY_EMAIL, duplicate: true };
  }

  const lock = LockService.getScriptLock();
  // tryLock rather than waitLock: the raw "Lock timeout: another process was
  // holding the lock for too long." leaves the requester unable to tell whether
  // their email went out. It did not — say so.
  if (!lock.tryLock(20000)) {
    throw new Error('The server is busy sending another request. Nothing was sent — ' +
      'wait a few seconds and press Send again.');
  }
  try {
    const again = cache.get(fingerprint);
    if (again) {
      return { ok: true, submissionId: again, count: totalUsers,
               sentTo: CONFIG.NOTIFY_EMAIL, duplicate: true };
    }

    const record = {
      submissionId: Utilities.getUuid().slice(0, 8).toUpperCase(),
      timestamp: Utilities.formatDate(
        new Date(), CONFIG.TIMEZONE || Session.getScriptTimeZone(),
        "EEEE, MMMM d, yyyy 'at' h:mm a z"),
      submitter: getSubmitterEmail_() || String(payload.submitterFallback || '').trim() || '(unknown)',
      term: term,
      course: course,
      courseInput: String(payload.courseInput || '').trim(),
      sections: sections,
      blocks: blocks,
      totalUsers: totalUsers,
      unverified: unverified,
      notes: String(payload.notes || '').trim(),
    };

    const mail = buildEmailBodies_(record);
    const options = {
      to: CONFIG.NOTIFY_EMAIL,
      subject: mail.subject,
      body: mail.text,
      htmlBody: mail.html,
      name: 'BU Law Bulk User Processor',
    };
    if (/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(record.submitter)) {
      options.replyTo = record.submitter;
    }
    MailApp.sendEmail(options);

    cache.put(fingerprint, record.submissionId, 300);

    return {
      ok: true,
      submissionId: record.submissionId,
      count: totalUsers,
      sentTo: CONFIG.NOTIFY_EMAIL,
      duplicate: false,
    };
  } finally {
    lock.releaseLock();
  }
}

// ===========================================================================
// Email
// ===========================================================================

/**
 * @param {Object} record
 * @return {{subject: string, html: string, text: string}}
 */
function buildEmailBodies_(record) {
  // -------------------------------------------------------------------------
  // Palette. Warm paper + near-black, with colour reserved for status:
  // green = verified, amber = unverified, red = off-domain address.
  // -------------------------------------------------------------------------
  const C = {
    paper: '#f4f3f0', card: '#ffffff', line: '#e2e0db', rule: '#ebe9e4',
    ink: '#1d1d1f', ink2: '#6f6e6a', ink3: '#8b8a86', onDark: '#a3a29e',
    okBg: '#e9f4ec', okLine: '#d3e6d8', ok: '#1f7a37',
    warnBg: '#fdf3e6', warnLine: '#f0dcbb', warn: '#a05a00',
    badBg: '#fdeff0', badLine: '#f5cdd1', bad: '#c4121f',
  };
  // Font stacks use SINGLE quotes inside: esc_ does not escape ", and these
  // live in double-quoted style attributes.
  const SANS = "-apple-system,BlinkMacSystemFont,'Segoe UI','Helvetica Neue',Helvetica,Arial,sans-serif";
  const MONO = "Consolas,'Lucida Console','Andale Mono',Monaco,'Courier New',monospace";

  const F = {
    // Small uppercase section label.
    cap: 'font-family:' + SANS + ';font-size:11px;line-height:16px;mso-line-height-rule:exactly;' +
         'letter-spacing:0.08em;text-transform:uppercase;color:' + C.ink2 + ';font-weight:600;',
    meta: 'font-family:' + MONO + ';font-size:11px;line-height:16px;mso-line-height-rule:exactly;color:' + C.ink3 + ';',
    body: 'font-family:' + SANS + ';font-size:14px;line-height:20px;mso-line-height-rule:exactly;color:' + C.ink + ';',
    code: 'font-family:' + MONO + ';font-size:13px;line-height:20px;mso-line-height-rule:exactly;color:' + C.ink + ';',
  };

  const blocks = record.blocks || [];
  const sections = record.sections || [];
  const course = record.course || {};
  const domain = CONFIG.DEFAULT_DOMAIN;

  // ---- subject (unchanged contract: not HTML, never escaped) ---------------
  // One label per section code even when a section meets on two patterns and
  // therefore occupies two rows — "… for LAW-JD-892 F1, F1" helps nobody.
  const seenCode = {};
  const codes = sections.map(function (s) {
    return s.section_code || shortSection_(s.section_full, course.course_number);
  }).filter(function (c) {
    if (!c || seenCode[c]) return false;
    seenCode[c] = true;
    return true;
  });
  const roleBits = blocks.map(function (b) {
    return b.role + ' × ' + b.users.count;
  }).join(', ');
  // course_id is hand-typed on the unverified path, so it reaches the subject
  // straight from the client; keep any line breaks out of the header.
  const subject = oneLine_(
    (record.unverified ? '[UNVERIFIED] ' : '') +
    '[Bulk Enroll] ' + roleBits + ' for ' + course.course_id +
    (codes.length ? ' ' + codes.join(', ') : '') +
    ' (' + record.term.label + ')');

  // ---- tallies across every role ------------------------------------------
  const foreignAll = [];
  const dupAll = [];
  const invalidAll = [];
  const ignoredAll = [];
  blocks.forEach(function (b) {
    (b.users.foreign || []).forEach(function (u) {
      foreignAll.push({ role: b.role, email: u.email, raw: u.raw });
    });
    (b.users.duplicates || []).forEach(function (d) {
      dupAll.push({ role: b.role, raw: d });
    });
    (b.users.invalid || []).forEach(function (x) {
      invalidAll.push({ role: b.role, raw: x.raw, reason: x.reason });
    });
    (b.users.ignored || []).forEach(function (w) {
      ignoredAll.push({ role: b.role, raw: w });
    });
  });

  // =========================================================================
  // HTML. Everything inline: Gmail strips <head>/<style>, so no classes and
  // no media queries. Single column throughout so it survives narrow widths
  // without the stacking rules a <style> block would have provided.
  // =========================================================================
  const H = [];
  const pad = 'padding-left:28px;padding-right:28px;';

  H.push('<div style="margin:0;padding:0;background-color:' + C.paper + ';">');
  H.push('<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" ' +
         'bgcolor="' + C.paper + '" style="background-color:' + C.paper + ';border-collapse:collapse;">' +
         '<tr><td align="center" style="padding:24px 12px;">');
  H.push('<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" align="center" ' +
         'bgcolor="' + C.card + '" style="width:600px;max-width:600px;background-color:' + C.card + ';' +
         'border:1px solid ' + C.line + ';border-collapse:collapse;">');

  // ---- header band --------------------------------------------------------
  H.push('<tr><td bgcolor="' + C.ink + '" style="background-color:' + C.ink + ';' + pad + 'padding-top:22px;padding-bottom:24px;">');
  H.push('<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;"><tr>' +
         '<td style="font-family:' + MONO + ';font-size:11px;line-height:16px;mso-line-height-rule:exactly;color:' + C.onDark + ';letter-spacing:0.04em;">' +
         'BULK USER PROCESSOR &middot; <span style="color:#ffffff;">' + esc_(record.submissionId) + '</span></td>' +
         '<td align="right" style="font-family:' + MONO + ';font-size:11px;line-height:16px;mso-line-height-rule:exactly;color:' + C.onDark + ';">' +
         esc_(record.timestamp) + '</td></tr></table>');

  H.push('<div style="padding-top:18px;font-family:' + SANS + ';font-size:26px;line-height:32px;' +
         'mso-line-height-rule:exactly;font-weight:600;letter-spacing:-0.02em;color:#ffffff;">' +
         esc_(course.course_id) +
         (codes.length
           ? ' <span style="color:' + C.onDark + ';font-weight:400;">' + esc_(codes.join(' · ')) + '</span>'
           : '') +
         '</div>');

  // Course meta. On the unverified path title carries the "(not found in …)"
  // message and the rest are blank, so filter before joining.
  const metaBits = [course.title, course.program, course.credits, record.term.label]
    .filter(function (x) { return x; })
    .map(function (x) { return esc_(x); });
  H.push('<div style="padding-top:6px;font-family:' + SANS + ';font-size:14px;line-height:20px;' +
         'mso-line-height-rule:exactly;color:#d6d4cf;">' + metaBits.join(' &middot; ') + '</div>');

  // Stat row: one per role, then sections. Rendered as cells of one table so
  // it stays aligned in clients that ignore inline-block.
  const stats = blocks.map(function (b) {
    return { n: b.users.count, label: b.role.toLowerCase() };
  });
  stats.push({ n: sections.length, label: sections.length === 1 ? 'section' : 'sections' });
  const statW = Math.floor(100 / stats.length);
  H.push('<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" ' +
         'style="margin-top:22px;border-top:1px solid #3a3a3d;border-collapse:collapse;"><tr>' +
         stats.map(function (s) {
           return '<td width="' + statW + '%" style="padding:14px 0 0;vertical-align:top;">' +
             '<div style="font-family:' + SANS + ';font-size:28px;line-height:32px;mso-line-height-rule:exactly;' +
             'font-weight:600;letter-spacing:-0.02em;color:#ffffff;">' + s.n + '</div>' +
             '<div style="font-family:' + MONO + ';font-size:11px;line-height:16px;mso-line-height-rule:exactly;' +
             'color:' + C.onDark + ';padding-top:2px;">' + esc_(s.label) + '</div></td>';
         }).join('') +
         '</tr></table>');
  H.push('</td></tr>');

  // ---- status strip -------------------------------------------------------
  const tally = [];
  if (dupAll.length) tally.push(dupAll.length + (dupAll.length === 1 ? ' duplicate dropped' : ' duplicates dropped'));
  if (invalidAll.length) tally.push(invalidAll.length + (invalidAll.length === 1 ? ' error' : ' errors'));
  const tallyText = tally.length ? tally.join(' · ') : 'no duplicates · no errors';

  if (record.unverified) {
    H.push(strip_(C.warnBg, C.warnLine, C.warn, SANS, MONO, pad,
      'Not found in ' + esc_(record.term.sheet) + ' — sent unverified',
      tallyText));
    H.push('<tr><td style="' + pad + 'padding-top:16px;">' +
      '<div style="' + F.body + 'color:' + C.warn + ';">' +
      'The course ID was typed by hand and could not be matched against the term tab. ' +
      'The sections below are exactly as entered and have not been checked.' +
      '</div></td></tr>');
  } else {
    H.push(strip_(C.okBg, C.okLine, C.ok, SANS, MONO, pad,
      'Verified against ' + esc_(record.term.sheet), tallyText));
  }

  // ---- off-domain warning -------------------------------------------------
  if (foreignAll.length) {
    H.push('<tr><td style="' + pad + 'padding-top:20px;">' +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="' + C.badBg + '" ' +
      'style="background-color:' + C.badBg + ';border:1px solid ' + C.badLine + ';border-collapse:collapse;"><tr>' +
      '<td style="padding:12px 14px;">' +
      '<div style="font-family:' + SANS + ';font-size:13px;line-height:18px;mso-line-height-rule:exactly;' +
      'font-weight:600;color:' + C.bad + ';">' +
      foreignAll.length + (foreignAll.length === 1 ? ' address is' : ' addresses are') +
      ' not @' + esc_(domain) + '</div>' +
      '<div style="font-family:' + MONO + ';font-size:12px;line-height:18px;mso-line-height-rule:exactly;' +
      'color:' + C.bad + ';padding-top:6px;">' +
      foreignAll.map(function (f) {
        return esc_(f.email) + ' <span style="color:' + C.ink3 + ';">(' + esc_(f.role) + ')</span>';
      }).join('<br>') +
      '</div>' +
      '<div style="font-family:' + SANS + ';font-size:12px;line-height:17px;mso-line-height-rule:exactly;' +
      'color:' + C.ink2 + ';padding-top:8px;">Nothing was rejected. These are left out of the ' +
      'copy/paste username lists below, since Blackboard expects @' + esc_(domain) + ' usernames.</div>' +
      '</td></tr></table></td></tr>');
  }

  // ---- paste blocks -------------------------------------------------------
  H.push('<tr><td style="' + pad + 'padding-top:26px;">');
  blocks.forEach(function (b, bi) {
    const local = (b.users.users || []).filter(function (u) { return !u.foreign; });
    const skipped = b.users.count - local.length;
    H.push('<div style="' + F.cap + (bi ? 'padding-top:18px;' : '') + '">' +
      esc_(b.role) + ' &middot; usernames</div>');
    H.push(pasteBox_(C, MONO,
      local.length ? esc_(local.map(function (u) { return u.username; }).join(', '))
                   : '<span style="color:' + C.ink3 + ';">none — every address for this role is off-domain</span>'));
    if (skipped) {
      H.push('<div style="' + F.meta + 'padding-top:6px;">' + skipped +
        (skipped === 1 ? ' off-domain address' : ' off-domain addresses') +
        ' left out — see the list above</div>');
    }
  });

  H.push('<div style="' + F.cap + 'padding-top:18px;">Sections &middot; section_full</div>');
  H.push(pasteBox_(C, MONO,
    sections.length
      ? sections.map(function (s) { return esc_(s.section_full || ''); }).join('<br>')
      : '<span style="color:' + C.ink3 + ';">none given</span>'));
  H.push('<div style="' + F.meta + 'padding-top:8px;">usernames comma-separated, @' + esc_(domain) +
    ' only &middot; sections one per line</div>');
  H.push('</td></tr>');

  // ---- note from submitter ------------------------------------------------
  if (record.notes) {
    H.push('<tr><td style="' + pad + 'padding-top:28px;">' +
      '<div style="' + F.cap + '">Note from submitter</div>' +
      '<div style="padding-top:6px;font-family:' + SANS + ';font-size:15px;line-height:22px;' +
      'mso-line-height-rule:exactly;color:' + C.ink + ';">&ldquo;' +
      esc_(record.notes).replace(/\n/g, '<br>') + '&rdquo;</div>' +
      '<div style="padding-top:4px;font-family:' + SANS + ';font-size:13px;line-height:18px;' +
      'mso-line-height-rule:exactly;color:' + C.ink2 + ';">&mdash; ' + esc_(record.submitter) +
      '</div></td></tr>');
  }

  // ---- resolved users -----------------------------------------------------
  // Gmail clips a message at roughly 102 KB and clips from the END, so the
  // per-row markup is kept lean and the table is capped. Everything above it
  // (the copy/paste blocks) and the plain-text part always carry the full list.
  const ROW_CAP = 120;
  const capped = record.totalUsers > ROW_CAP;

  H.push('<tr><td style="' + pad + 'padding-top:30px;">');
  H.push('<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;"><tr>' +
    '<td style="' + F.cap + '">Resolved users &middot; ' + record.totalUsers + '</td>' +
    '<td align="right" style="' + F.meta + '">username &rarr; email &middot; as entered</td>' +
    '</tr></table>');

  // Short stack for the repeated table cells: the full MONO stack costs ~60
  // bytes per cell, three cells per row, which is what blows the size budget.
  const TMONO = "Consolas,Menlo,monospace";
  const CELL = 'padding:6px 8px 6px 0;border-bottom:1px solid ' + C.rule +
               ';font-family:' + TMONO + ';line-height:18px;';

  const rows = [];
  let n = 0;
  blocks.forEach(function (b) {
    // Past the cap every row of this block would be skipped, leaving a header
    // asserting people that aren't shown. Drop the header too.
    if (n >= ROW_CAP) return;
    rows.push('<tr><td colspan="3" style="padding:12px 0 4px;font-family:' + TMONO +
      ';font-size:11px;line-height:16px;font-weight:700;color:' + C.ink + ';">' +
      esc_(b.role.toUpperCase()) + ' &middot; ' + b.users.count + '</td></tr>');
    (b.users.users || []).forEach(function (u) {
      n++;
      if (n > ROW_CAP) return;
      const tint = u.foreign ? 'background-color:' + C.badBg + ';' : '';
      rows.push('<tr>' +
        '<td width="28" style="' + CELL + tint + 'font-size:11px;color:' + C.ink3 + ';padding-left:8px;">' +
          pad_(n, 2) + '</td>' +
        '<td style="' + CELL + tint + 'font-size:13px;color:' + (u.foreign ? C.bad : C.ink) + ';">' +
          '<strong>' + esc_(u.username) + '</strong> <span style="color:' + C.ink3 + ';">&rarr;</span> ' +
          esc_(u.email) +
          (u.foreign ? ' <span style="font-size:11px;">' + esc_(u.note) + '</span>' : '') +
        '</td>' +
        '<td align="right" style="' + CELL + tint + 'font-size:11px;color:' + C.ink3 + ';">' +
          esc_(u.raw) + '</td>' +
      '</tr>');
    });
  });
  H.push('<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" ' +
    'style="margin-top:10px;border-top:2px solid ' + C.ink + ';border-collapse:collapse;">' +
    rows.join('') + '</table>');

  if (capped) {
    H.push('<div style="' + F.meta + 'padding-top:8px;color:' + C.warn + ';">' +
      'Showing the first ' + ROW_CAP + ' of ' + record.totalUsers +
      '. The complete list is in the copy/paste block above and in the plain-text ' +
      'version of this email — nothing was dropped from the request.</div>');
  }

  if (dupAll.length) {
    H.push('<div style="' + F.meta + 'padding-top:8px;">dropped as duplicate: ' +
      dupAll.map(function (d) { return esc_(d.raw) + ' (' + esc_(d.role) + ')'; }).join(', ') + '</div>');
  }
  if (invalidAll.length) {
    H.push('<div style="font-family:' + MONO + ';font-size:11px;line-height:16px;' +
      'mso-line-height-rule:exactly;color:' + C.bad + ';padding-top:4px;">skipped as invalid: ' +
      invalidAll.map(function (x) {
        return esc_(x.raw) + ' (' + esc_(x.reason) + ')';
      }).join(', ') + '</div>');
  }
  if (ignoredAll.length) {
    H.push('<div style="' + F.meta + 'padding-top:4px;">read as display names, not accounts: ' +
      ignoredAll.map(function (x) { return esc_(x.raw); }).join(', ') +
      ' &middot; if any of these is a real username, put it on its own line</div>');
  }
  H.push('</td></tr>');

  // ---- record -------------------------------------------------------------
  const recRows = [
    ['submission_id', esc_(record.submissionId)],
    ['timestamp', esc_(record.timestamp)],
    ['term_sheet', esc_(record.term.sheet)],
    ['submitted_by', esc_(record.submitter)],
    ['course_input', record.courseInput
      ? '&quot;' + esc_(record.courseInput) + '&quot; &rarr; ' + esc_(course.course_id)
      : '<span style="color:' + C.ink3 + ';">(picked from the list)</span>'],
  ];
  H.push('<tr><td style="' + pad + 'padding-top:28px;padding-bottom:26px;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="' + C.paper + '" ' +
    'style="background-color:' + C.paper + ';border-collapse:collapse;"><tr><td style="padding:14px 16px;">' +
    recRows.map(function (r) {
      return '<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;"><tr>' +
        '<td width="110" style="font-family:' + MONO + ';font-size:11px;line-height:18px;' +
        'mso-line-height-rule:exactly;color:' + C.ink2 + ';vertical-align:top;">' + r[0] + '</td>' +
        '<td style="font-family:' + MONO + ';font-size:11px;line-height:18px;mso-line-height-rule:exactly;' +
        'color:' + C.ink + ';">' + r[1] + '</td></tr></table>';
    }).join('') +
    '</td></tr></table></td></tr>');

  H.push('</table>');
  H.push('<div style="padding:14px 4px 0;font-family:' + SANS + ';font-size:11px;line-height:16px;' +
    'mso-line-height-rule:exactly;color:' + C.ink3 + ';max-width:600px;">' + esc_(CONFIG.APP_TITLE) + '</div>');
  H.push('</td></tr></table></div>');

  // =========================================================================
  // Plain text. Never escaped — raw values only.
  // =========================================================================
  const L = [];
  if (record.unverified) L.push('*** UNVERIFIED COURSE ***');
  L.push(course.course_id + (codes.length ? ' ' + codes.join(', ') : ''));
  if (metaBits.length) {
    L.push([course.title, course.program, course.credits, record.term.label]
      .filter(function (x) { return x; }).join(' · '));
  }
  L.push('');
  L.push(record.unverified
    ? 'NOT FOUND in ' + record.term.sheet + ' — typed by hand, sections unchecked.'
    : 'Verified against ' + record.term.sheet);
  L.push(roleBits + '  ·  ' + tallyText);
  L.push('');

  if (foreignAll.length) {
    L.push('!! ' + foreignAll.length + ' address(es) NOT @' + domain + ':');
    foreignAll.forEach(function (f) { L.push('   ' + f.email + '  (' + f.role + ')'); });
    L.push('   Nothing rejected; these are left out of the username lists below.');
    L.push('');
  }

  L.push('--- COPY / PASTE ------------------------------------------------');
  blocks.forEach(function (b) {
    const local = (b.users.users || []).filter(function (u) { return !u.foreign; });
    L.push(b.role + ' · usernames:');
    L.push('  ' + (local.length ? local.map(function (u) { return u.username; }).join(', ')
                                : '(none — all off-domain)'));
  });
  L.push('Sections:');
  if (sections.length) {
    sections.forEach(function (s) { L.push('  ' + (s.section_full || '')); });
  } else {
    L.push('  (none given)');
  }
  L.push('');

  L.push('--- RESOLVED USERS (' + record.totalUsers + ') --------------------------------');
  let tn = 0;
  blocks.forEach(function (b) {
    L.push('');
    L.push(b.role.toUpperCase() + ' · ' + b.users.count);
    (b.users.users || []).forEach(function (u) {
      tn++;
      L.push('  ' + pad_(tn, 3) + '  ' + u.username + ' -> ' + u.email +
        (u.foreign ? '   <== NOT @' + domain : '') +
        (u.raw !== u.email && u.raw !== u.username ? '   [as entered: ' + u.raw + ']' : ''));
    });
  });
  L.push('');
  if (dupAll.length) {
    L.push('dropped as duplicate: ' + dupAll.map(function (d) { return d.raw + ' (' + d.role + ')'; }).join(', '));
  }
  if (invalidAll.length) {
    L.push('skipped as invalid: ' + invalidAll.map(function (x) { return x.raw + ' (' + x.reason + ')'; }).join(', '));
  }
  if (ignoredAll.length) {
    L.push('read as display names, not accounts: ' +
      ignoredAll.map(function (x) { return x.raw; }).join(', '));
    L.push('  (if any of these is a real username, put it on its own line)');
  }
  if (record.notes) {
    L.push('');
    L.push('Note from submitter:');
    L.push('  "' + record.notes + '"');
    L.push('  — ' + record.submitter);
  }
  L.push('');
  L.push('--- RECORD ------------------------------------------------------');
  L.push('submission_id  ' + record.submissionId);
  L.push('timestamp      ' + record.timestamp);
  L.push('term_sheet     ' + record.term.sheet);
  L.push('submitted_by   ' + record.submitter);
  L.push('course_input   ' + (record.courseInput
    ? '"' + record.courseInput + '" -> ' + course.course_id
    : '(picked from the list)'));

  return { subject: subject, html: H.join(''), text: L.join('\n') };
}

/** A full-width status strip: coloured band with a headline and a right tally. */
function strip_(bg, line, fg, sans, mono, pad, headline, tally) {
  return '<tr><td bgcolor="' + bg + '" style="background-color:' + bg + ';' + pad +
    'padding-top:10px;padding-bottom:10px;border-bottom:1px solid ' + line + ';">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;"><tr>' +
    '<td style="font-family:' + sans + ';font-size:13px;line-height:18px;mso-line-height-rule:exactly;' +
    'font-weight:600;color:' + fg + ';">' + headline + '</td>' +
    '<td align="right" style="font-family:' + mono + ';font-size:11px;line-height:16px;' +
    'mso-line-height-rule:exactly;color:' + fg + ';">' + tally + '</td>' +
    '</tr></table></td></tr>';
}

/** The mono copy/paste box: paper fill with a heavy left rule. */
function pasteBox_(C, mono, inner) {
  return '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" ' +
    'style="margin-top:8px;border-collapse:collapse;"><tr><td bgcolor="' + C.paper + '" ' +
    'style="background-color:' + C.paper + ';border-left:3px solid ' + C.ink + ';padding:12px 14px;' +
    'font-family:' + mono + ';font-size:13px;line-height:20px;mso-line-height-rule:exactly;' +
    'color:' + C.ink + ';word-break:break-word;">' + inner + '</td></tr></table>';
}

// ===========================================================================
// Course index (read + cache)
// ===========================================================================

/**
 * Build (or reuse) the course index for one term tab.
 * @return {{courses: Array<Object>, byKey: Object<string, number>}}
 */
function getCourseIndex_(sheetName) {
  if (!sheetName || !CONFIG.TERM_SHEET_PATTERN.test(sheetName)) {
    throw new Error('"' + sheetName + '" is not a valid term tab.');
  }

  // Resolve the sheet BEFORE touching the cache: the key has to describe the
  // data, not just the tab it lives on. Keying on the name alone is what let a
  // re-imported tab keep serving the previous term's index for hours — the
  // only way to shake it loose was to rename the tab, which is exactly the
  // "renaming it to spring made the course appear" symptom.
  const sheet = getSpreadsheet_().getSheetByName(sheetName);
  if (!sheet) throw new Error('Tab "' + sheetName + '" not found in the spreadsheet.');

  // getLastRow/getLastColumn are metadata reads — they do not pull cell values,
  // so this stays cheap on a cache hit.
  const cacheKey = 'ci_v3_' + cacheGeneration_() + '_' + sheetName +
    '_' + sheet.getLastRow() + 'x' + sheet.getLastColumn();

  const cached = cacheGetLarge_(cacheKey);
  if (cached) {
    try { return JSON.parse(cached); } catch (e) { /* fall through and rebuild */ }
  }

  const values = sheet.getDataRange().getDisplayValues();
  if (values.length < 2) throw new Error('Tab "' + sheetName + '" has no data rows.');

  // Header map: tolerates reordered / renamed-case / extra columns.
  const header = {};
  values[0].forEach(function (h, i) {
    const key = String(h).replace(/^﻿/, '').trim().toLowerCase().replace(/\s+/g, '_');
    if (key && header[key] === undefined) header[key] = i;
  });
  if (header.course_id === undefined) {
    throw new Error('Tab "' + sheetName + '" has no "course_id" column. Found: ' +
      values[0].join(', '));
  }
  const at = function (row, name) {
    const i = header[name];
    return i === undefined ? '' : String(row[i] == null ? '' : row[i]).trim();
  };

  const courses = [];
  const byKey = {};
  const byId = {};
  // Which byKey entries were claimed by a course's own id rather than by one
  // of the derived aliases, so an alias can never overwrite a real id.
  const primaryKeys = {};

  for (let r = 1; r < values.length; r++) {
    const row = values[r];
    const courseId = at(row, 'course_id');
    if (!courseId) continue;

    let course = byId[courseId];
    if (!course) {
      course = {
        course_id: courseId,
        course_number: at(row, 'course_number'),
        title: at(row, 'title'),
        program: at(row, 'program'),
        credits: at(row, 'credits'),
        key: norm_(courseId),
        sections: [],
      };
      byId[courseId] = course;
      // A course's own id always wins over an alias another course donated,
      // but never over another course's id — an unguarded write here would let
      // a later course silently capture an earlier one's exact key and make it
      // unreachable by lookup.
      if (primaryKeys[course.key] === undefined) {
        byKey[course.key] = courses.length;
        primaryKeys[course.key] = true;
      }
      // Also index the un-prefixed form so "JD 720" hits without gymnastics.
      const bare = course.key.replace(/^LAW/, '');
      if (bare && byKey[bare] === undefined) byKey[bare] = courses.length;
      const numKey = norm_(course.course_number);
      if (numKey && byKey[numKey] === undefined) byKey[numKey] = courses.length;
      courses.push(course);
    }

    const sectionFull = at(row, 'section_full') ||
      [course.course_number, at(row, 'section_code')].filter(Boolean).join(' ');
    course.sections.push({
      section_code: at(row, 'section_code'),
      section_full: sectionFull,
      semester: at(row, 'semester'),
      date_range: at(row, 'date_range'),
      days: at(row, 'days'),
      start_time: at(row, 'start_time'),
      end_time: at(row, 'end_time'),
      section_credits: at(row, 'section_credits'),
      instructors: at(row, 'instructors'),
      instructor_emails: at(row, 'instructor_emails'),
      building: at(row, 'building'),
      room: at(row, 'room'),
      meeting_tba: /^(true|yes|1|x)$/i.test(at(row, 'meeting_tba')),
    });
  }

  const index = { courses: courses, byKey: byKey };
  cachePutLarge_(cacheKey, JSON.stringify(index), CONFIG.CACHE_TTL);
  return index;
}

/**
 * Monotonic counter folded into every course-index cache key. Bumping it
 * orphans every existing entry at once, which is the only invalidation that
 * also covers tabs that have since been renamed or deleted — walking
 * getTerms() and deleting per-tab keys cannot reach those.
 */
function cacheGeneration_() {
  try {
    return PropertiesService.getScriptProperties().getProperty('ci_gen') || '0';
  } catch (e) {
    return '0';
  }
}

/**
 * Drop every cached course index. Safe to call from anywhere: it bumps a
 * counter rather than trying to enumerate keys.
 */
function clearCourseCache() {
  try {
    const props = PropertiesService.getScriptProperties();
    const next = String((Number(props.getProperty('ci_gen')) || 0) + 1);
    props.setProperty('ci_gen', next);
  } catch (e) {
    // Properties unavailable: fall back to deleting the keys we can name.
    const cache = CacheService.getScriptCache();
    getTerms().forEach(function (t) {
      cacheRemoveLarge_(cache, 'ci_v3_' + cacheGeneration_() + '_' + t.sheet);
    });
  }
  return 'Course cache cleared.';
}

/** Called from the web app's "Refresh" control; returns the rebuilt term list. */
function refreshCourses() {
  clearCourseCache();
  return getTerms();
}

/** Spreadsheet menu, so the cache can be cleared without the script editor. */
function onOpen() {
  try {
    SpreadsheetApp.getUi()
      .createMenu('Bulk User Processor')
      .addItem('Refresh course cache', 'clearCourseCache')
      .addToUi();
  } catch (e) {
    // Not bound to a spreadsheet (or no UI context) — nothing to add.
  }
}

// ===========================================================================
// Helpers
// ===========================================================================

function getSpreadsheet_() {
  if (CONFIG.SPREADSHEET_ID) return SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
  const active = SpreadsheetApp.getActiveSpreadsheet();
  if (!active) {
    throw new Error('No spreadsheet available. Set CONFIG.SPREADSHEET_ID in Code.gs, ' +
      'or bind this script to the spreadsheet via Extensions > Apps Script.');
  }
  return active;
}

/**
 * Who is making the request — '' when we genuinely cannot tell.
 *
 * The web app runs as USER_DEPLOYING, so getActiveUser() comes back empty for
 * anyone outside the deployer's domain. Falling back to getEffectiveUser()
 * there does not identify the requester: it returns the DEPLOYER, which stamped
 * every such request with the admin's own address and pointed Reply-To back at
 * them. An empty string is the honest answer; the caller substitutes the
 * address the client collected, or '(unknown)'.
 */
function getSubmitterEmail_() {
  try { return Session.getActiveUser().getEmail() || ''; } catch (e) { return ''; }
}

/** Uppercase, strip everything that isn't a letter or digit. */
function norm_(s) {
  return String(s == null ? '' : s).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** The forms of a typed course code worth trying against the index. */
function candidateKeys_(input) {
  const n = norm_(input);
  const keys = [n];
  if (n.indexOf('LAW') === 0) keys.push(n.slice(3));
  else keys.push('LAW' + n);
  return keys.filter(function (k, i, a) { return k && a.indexOf(k) === i; });
}

function joinTime_(start, end) {
  if (start && end) return start + '–' + end;
  return start || end || '';
}

/** "LAW JD 720 A1" + "LAW JD 720" -> "A1" */
function shortSection_(sectionFull, courseNumber) {
  if (!sectionFull) return '';
  if (courseNumber && sectionFull.indexOf(courseNumber) === 0) {
    return sectionFull.slice(courseNumber.length).trim();
  }
  const parts = String(sectionFull).trim().split(/\s+/);
  return parts[parts.length - 1];
}

function esc_(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Header-safe: subjects must not carry line breaks. */
function oneLine_(s) {
  return String(s == null ? '' : s).replace(/[\r\n]+/g, ' ').trim();
}

function pad_(n, width) {
  let s = String(n);
  while (s.length < width) s = ' ' + s;
  return s;
}

function md5_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, s)
    .map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); })
    .join('');
}

// CacheService caps a value at 100 KB — that is 100 KB of UTF-8 BYTES, while
// slicing here counts UTF-16 code units. Course titles carry curly quotes and
// dashes (3 bytes each), so a 90000-char chunk could cross the byte limit and
// make putAll throw into the catch below, silently disabling caching. 30000
// leaves room for the payload to be entirely multi-byte and still fit.
const CACHE_CHUNK = 30000;

function cachePutLarge_(key, value, ttl) {
  const cache = CacheService.getScriptCache();
  const chunks = [];
  let i = 0;
  while (i < value.length) {
    let end = Math.min(i + CACHE_CHUNK, value.length);
    // Never cut between the halves of a surrogate pair: each half would be
    // stored as a lone unpaired code unit and the rejoined string would no
    // longer parse as JSON. (An emoji in a course title is all it would take.)
    const code = value.charCodeAt(end - 1);
    if (end < value.length && code >= 0xd800 && code <= 0xdbff) end--;
    chunks.push(value.slice(i, end));
    i = end;
  }
  // Too big to be worth caching; read live each time. Bail BEFORE removing the
  // old entry — dropping a usable copy to then write nothing would turn this
  // into a permanent cache miss instead of a merely stale one.
  if (chunks.length > 40) {
    console.warn('Course index for "%s" is %s chars — too large to cache; ' +
      'every lookup will re-read the sheet.', key, value.length);
    return;
  }
  cacheRemoveLarge_(cache, key);
  const map = {};
  chunks.forEach(function (c, i) { map[key + '__' + i] = c; });
  map[key + '__n'] = String(chunks.length);
  try { cache.putAll(map, ttl); } catch (e) { /* cache is best-effort */ }
}

function cacheGetLarge_(key) {
  const cache = CacheService.getScriptCache();
  const n = Number(cache.get(key + '__n'));
  if (!n) return null;
  const wanted = [];
  for (let i = 0; i < n; i++) wanted.push(key + '__' + i);
  const got = cache.getAll(wanted);
  let out = '';
  for (let i = 0; i < n; i++) {
    const part = got[key + '__' + i];
    if (part === undefined || part === null) return null; // partial expiry -> rebuild
    out += part;
  }
  return out;
}

function cacheRemoveLarge_(cache, key) {
  const n = Number(cache.get(key + '__n'));
  const keys = [key + '__n'];
  for (let i = 0; i < (n || 40); i++) keys.push(key + '__' + i);
  try { cache.removeAll(keys); } catch (e) { /* best effort */ }
}

// ===========================================================================
// Manual test hooks: run these from the Apps Script editor.
// ===========================================================================

function TEST_terms() {
  const terms = getTerms();
  Logger.log('Term tabs found: %s', terms.length);
  terms.forEach(function (t) { Logger.log('  %s  ->  %s', t.sheet, t.label); });
  if (!terms.length) Logger.log('!! No tabs matched %s', CONFIG.TERM_SHEET_PATTERN);
  return terms;
}

function TEST_lookup() {
  const terms = getTerms();
  if (!terms.length) throw new Error('No term tabs found.');
  const sheet = terms[0].sheet;
  Logger.log('Looking up against %s', sheet);

  ['JD 720', 'LAW-JD-720', 'law jd 720', 'jd720', 'AM 700', 'LAW AM 700 B1', 'JD 999', 'JD 7']
    .forEach(function (q) {
      const r = lookupCourse(sheet, q);
      if (r.status === 'found') {
        Logger.log('  "%s" -> FOUND %s "%s" (%s sections)%s', q, r.course.course_id,
          r.course.title, r.course.sections.length,
          r.preselect ? ' preselect=' + r.preselect : '');
      } else if (r.status === 'ambiguous') {
        Logger.log('  "%s" -> AMBIGUOUS, %s candidates: %s', q, r.candidates.length,
          r.candidates.slice(0, 6).map(function (c) { return c.course_id; }).join(', '));
      } else {
        Logger.log('  "%s" -> NOT FOUND', q);
      }
    });
}

function TEST_search() {
  const terms = getTerms();
  if (!terms.length) throw new Error('No term tabs found.');
  const sheet = terms[0].sheet;
  ['j', 'jd', 'jd 7', 'jd72', 'AM 7', 'contracts', 'LAW JD 724 A'].forEach(function (q) {
    const r = searchCourses(sheet, q, 5);
    Logger.log('  "%s" -> %s match(es), top: %s', q, r.total,
      r.results.map(function (x) {
        return x.course_id + (x.preselect ? '/' + x.preselect : '');
      }).join(', ') || '(none)');
  });
}

function TEST_parseUsers() {
  const r = parseUsers('abc@bu.edu, def,  ghi@bu.edu\njkl; abc\nmno@gmail.com, !!bad!!');
  Logger.log('valid (%s):', r.count);
  r.users.forEach(function (u) { Logger.log('  %s -> %s  %s', u.raw, u.email, u.note || ''); });
  Logger.log('duplicates: %s', JSON.stringify(r.duplicates));
  Logger.log('invalid: %s', JSON.stringify(r.invalid));
  return r;
}

/** Sends one real email using the first course on the newest term tab. */
function TEST_sendSample() {
  const terms = getTerms();
  if (!terms.length) throw new Error('No term tabs found.');
  const index = getCourseIndex_(terms[0].sheet);
  const course = index.courses[0];
  const result = submitRequest({
    term: terms[0].sheet,
    courseInput: course.course_id,
    courseId: course.course_id,
    unverified: false,
    sections: course.sections.map(function (s) { return s.section_full; }),
    blocks: [
      { role: CONFIG.ROLES[0], usersRaw: 'testuser1, testuser2@bu.edu, testuser1, outside@gmail.com' },
      { role: CONFIG.ROLES[1], usersRaw: 'profone@bu.edu, proftwo' },
    ],
    notes: 'Sent by TEST_sendSample(), two roles in one request.',
  });
  Logger.log(JSON.stringify(result, null, 2));
  return result;
}

function TEST_sendSampleUnverified() {
  const terms = getTerms();
  if (!terms.length) throw new Error('No term tabs found.');
  const result = submitRequest({
    term: terms[0].sheet,
    courseInput: 'OL 999',
    unverified: true,
    sectionsText: 'LAW OL 999 A1\nLAW OL 999 B1',
    role: CONFIG.ROLES[2],
    usersRaw: 'someone, another@bu.edu',
    notes: 'Sent by TEST_sendSampleUnverified().',
  });
  Logger.log(JSON.stringify(result, null, 2));
  return result;
}
