# Hacker News Intelligence architecture

The current version uses Hacker News as the discovery and discussion layer, Decodo Web Data API as the external-web enrichment layer, and an LLM in four roles: low-cost triage, isolated per-story analysis, cross-story synthesis, and evidence-checked editorial summarization. Research can run as the existing current snapshot or as optional historical analysis across the past 7, 30, or 90 days.

## Research quality upgrades

- Triage uses bounded mixed-source batches (25 candidates in Deep mode) and a global shortlist, with explicit limits on weak, discussion-free leads.
- Independent story topic keys must match the story subject. Shared generic issue labels cannot by themselves establish recurring themes.
- Synthesized findings are reconciled with their claimed provenance. Content opportunities need concrete evidence excerpts, and missed questions can be recovered from original comments or Ask HN submissions. Recovery requires a substantial proportion of the proposed issue terms in one independently authored passage with an explicit question or observable friction signal. Inferred discussion questions additionally require a matching interrogative passage; sentence boundaries are recognized even when HN comment HTML has concatenated sentences without whitespace. Claims about workplace performance need explicit work-related support rather than unrelated personal accounts. Broad topical analogies and generic discussions cannot fill the content-opportunity quota.
- A final editorial pass generates a short evidence-checked overview. The model cites stable, story-scoped evidence references for each substantive sentence instead of copying evidence quotations back into JSON; the backend resolves those references and validates claim wording, source identity, and sentence coverage. Legacy exact-quote citations remain accepted. Invalid claims still trigger a conservative fallback.
- Diagnostics record triage batches/nominations, opportunity acceptance and recovery, and the editorial summary mode.
- Public CI runs the full backend regression suite, retaining Web Data API tests alongside research-quality tests.

## Pipeline

1. The frontend first chooses a research scope. `Current snapshot` is the default and keeps the existing behavior. `Historical trends` reveals 7-day, 30-day, and 90-day ranges. Research depth (`quick`, `standard`, `deep`) remains a separate control.
2. Current-snapshot runs also expose the existing Hacker News source filters (`top`, `new`, `ask`, `show`). In the UI, `new` is described as “New HN submissions” to make clear that submission recency does not imply publication recency. Historical runs deliberately hide these live-feed filters because past front-page membership cannot be reconstructed reliably from the current HN feeds.
3. Current-snapshot discovery uses the free official Hacker News API exactly as before. Historical discovery uses the HN Algolia search index with `created_at_i` ranges and the `story` tag. It retrieves bounded ranked metadata separately from each seven-day slice, avoiding a global top-N that could miss quieter weeks before temporal balancing. Ask HN and Show HN tags on returned stories are retained for diversity selection. The Web Data API is not used to reproduce data already available from Hacker News.
4. Historical discovery considers a much larger metadata-only pool before any LLM call: up to 250 stories for 7 days, 500 for 30 days, and 1,000 for 90 days. Stories are ranked by HN engagement, a best-effort one-candidate-per-populated-week seed preserves chronological breadth, and daily/weekly caps prevent a single news day from dominating the candidate set. About 18% of candidate slots are reserved for Ask HN and Show HN diversity when those stories are available.
5. Historical candidate budgets scale with both time range and research depth. A second set of temporal caps is applied to the final investigation shortlist so the expensive analysis phase also stays distributed across the selected period.
6. Obvious unusable items are removed and duplicate stories across HN surfaces are merged.
7. A lightweight LLM triage pass sees only HN metadata and submission text. Historical candidates also include their submission timestamps and are round-robin interleaved by week before triage batching, allowing every batch to consider different dates. The final shortlist likewise interleaves nominees across weeks within each priority level, without promoting low-priority stories over high-priority candidates. Comments are not fetched before triage. Every selected lead with an external URL is then treated as an enrichment target. This is a deterministic pipeline rule; the triage LLM does not decide whether a selected URL should be followed.
8. Research depth controls the candidate pool, shortlist size, comment depth, Markdown budget, and LLM output budgets. External-page attempts track the shortlist: every selected lead with an external URL is attempted.
9. HN comments are fetched only for shortlisted leads. Historical stories discovered through Algolia are hydrated from the official HN item API when their comment IDs are needed.
10. Every shortlisted external URL is sent to Decodo Web Data API. Requests use `proxy_pool: "premium"`, `headless: "html"`, and `markdown: true`. Failed external retrieval is non-fatal. Scraping and story analysis are pipelined: as soon as one story's external-page attempt finishes, that story can enter analysis while other pages are still being fetched. Scraping and analysis keep separate concurrency caps (4 and the depth-specific story-analysis limit), so one slow page no longer blocks all analysis.
11. Retrieval success is separated from evidence usability. A deterministic pre-check hard-rejects only clear failures such as very thin responses, access challenges, login/error pages, and generic Notion workspace shells. Ambiguous JavaScript/app-shell markers are flagged as suspicious rather than rejected; the already-scheduled isolated story-analysis call inspects the retrieved Markdown and makes the final semantic usability decision. Retrieved-but-unusable Markdown is not supplied as source evidence to downstream synthesis.
12. Large usable Markdown pages are compacted before LLM analysis. The tool keeps the opening section, page headings, and ending section instead of sending the complete page blindly.
13. Each shortlisted story is analyzed in its own LLM call as soon as its own scrape state is known. This isolation prevents details from unrelated stories leaking into one another and keeps the linked source distinct from HN reaction.
14. The batch triage call assigns a canonical lowercase `topicKey` to every selected story, reusing the exact key for genuinely related subject families visible in the candidate set. Each isolated story analysis confirms or corrects that key after reading the source/discussion and adds narrower `issueKeys` for angles such as calibration, benchmarking, cost, or sandbox overhead.
15. Theme validation starts from exact `topicKey` matches across at least two independently analyzed stories. Generic topic keys such as `ai`, `security`, `python`, `tooling`, and `developer-tools` are rejected. Exact key equality alone is not sufficient: stories must also have concrete story-to-story support through a shared non-generic subject anchor. Historical runs add one more requirement: a theme must span a meaningful portion of the selected period to qualify as recurring. Concentrated same-event clusters remain standalone spikes rather than being promoted to sustained trends.
16. The synthesis stage receives story timestamps and deterministic temporal metadata in historical mode. It may describe supported recurrence but is explicitly prevented from claiming growth, decline, acceleration, or exhaustive coverage when the selected evidence does not establish those claims.
17. MongoDB stores the configuration, selected research leads, analyses, report, run statistics, and LLM token usage. Recurring monitors reuse the same pipeline and can store either current-snapshot or historical research plans.
18. Current-snapshot statistics expose per-source contribution for both the candidate pool and investigated shortlist. Historical runs instead expose how many stories were ranked across the selected period before temporal balancing.

A normal Quick run therefore uses one triage call, up to five compact story-analysis calls, and one synthesis call. Quick mode also excludes HN-native stories with no external URL and zero comments so its limited investigation slots stay evidence-dense. Malformed structured output can trigger one retry for the affected stage.

## Historical coverage in reports

Historical discovery records the exact UTC search window and the investigated submission dates. Completed reports and Markdown exports show the oldest and newest selected submissions, the number of distinct UTC calendar dates represented, and investigated-story counts for consecutive seven-day segments (oldest first). This makes it possible to evaluate how broadly a run samples a 7-, 30-, or 90-day period. These are **sampling diagnostics**, not claims that Hacker News activity or a technical subject increased or decreased over the period. The current-snapshot workflow and older saved reports without these fields continue to work unchanged.

## Research depth

The current version defaults are intentionally easy to tune:

| Depth | Candidate stories | Selected leads | External pages | Comments per selected story | Markdown per usable page |
| --- | ---: | ---: | ---: | ---: | ---: |
| Quick | 30 | 5 | up to 5 | 5 | 12,000 chars |
| Standard | 60 | 10 | up to 10 | 8 | 16,000 chars |
| Deep | 100 | 16 | up to 16 | 12 | 22,000 chars |

These are research budgets, not claims about the amount of useful content on Hacker News. The LLM may select fewer leads when the available candidates are weak. Any selected lead with an external URL is attempted; failures remain non-fatal.

Historical mode expands the metadata and shortlist budgets without scaling linearly with the length of the period:

| Historical range | Quick candidates / leads | Standard candidates / leads | Deep candidates / leads | Metadata considered before balancing |
| --- | ---: | ---: | ---: | ---: |
| Past 7 days | 35 / 6 | 50 / 10 | 65 / 14 | up to 250 |
| Past 30 days | 55 / 8 | 80 / 14 | 100 / 20 | up to 500 |
| Past 90 days | 80 / 10 | 120 / 18 | 150 / 26 | up to 1,000 |

Historical candidate caps are 10 stories per day for 7-day runs, 5 per day and 25 per seven-day bucket for 30-day runs, and 3 per day and 20 per seven-day bucket for 90-day runs. The investigation shortlist uses tighter caps so expensive LLM analysis cannot collapse onto one event-heavy date.

## LLM quality and cost controls

- Triage uses a cheaper provider-specific model by default: Claude Haiku, GPT-4o mini, or Gemini Flash. Set `LLM_TRIAGE_MODEL` to override it.
- Candidate comments are not sent to triage.
- Comments are fetched only for selected leads.
- Per-story analysis uses the primary configured model but has a tight structured-output budget.
- Each story sees only its own HN metadata, comments, and optional external Markdown, preventing cross-story contamination.
- Comment IDs and authors are preserved during story analysis. Material discussion claims carry supporting comment IDs so a single anecdote cannot silently become "commenters said" during synthesis.
- External Markdown gets a larger budget than the previous two-call experiment because source detail is valuable, while output length is constrained instead.
- Final synthesis consumes structured story analyses rather than raw articles and comments, keeping its context compact.
- Each run stores reported input/output token usage when the configured provider returns usage metadata.

## Evidence model

The application intentionally keeps these layers separate:

- Hacker News engagement and submission data show what was shared and attracted discussion.
- External Markdown explains the actual subject, project, technique, or issue behind a linked submission.
- Hacker News comments reveal the questions, concerns, comparisons, disagreements, and practical problems developers focus on.

If a selected linked page cannot be retrieved, or it is retrieved but does not expose usable page-specific content, that state is kept distinct from HN-native evidence and the tool does not reconstruct the page from comments. Only `success` pages count as usable source evidence; `unusable` pages can still contribute HN submission/discussion evidence. Run statistics separately track requested, retrieved, usable, unusable, and failed external pages. Both detailed research leads and synthesized findings use the same four user-facing evidence labels: Source-backed, Discussion-only, HN submission only, or Source + discussion. For each synthesized finding, the synthesis model must explicitly identify which supporting story IDs contributed usable external-source evidence, HN-discussion evidence, or HN-submission evidence. The backend validates those provenance IDs against the saved story records, drops unsupported story IDs, and derives the final evidence label deterministically rather than trusting a model-selected label. Zero-comment HN-native submissions are therefore kept distinct from actual discussion evidence everywhere in the report. Legacy saved runs are still rendered compatibly.

The final report must cite the HN story IDs supporting each synthesized finding, retain explicit evidence provenance for those IDs, and attach the backend-derived evidence-basis label. A recurring theme needs at least two distinct stories that independently confirm the same normalized canonical `topicKey`, plus concrete co-membership evidence between those stories. The topic key names a concrete subject family such as `typed-decision-models` or `developer-sandboxing`; per-story `issueKeys` describe narrower angles. The validator accepts a connection when stories share a non-generic subject anchor or at least two independently produced issue keys. Human/work themes are stricter: hiring/interview design, individual skill maintenance, career strategy, education, and productivity are not merged through broad issue overlap and require a concrete shared subject anchor. Mere analogy, programming-language overlap, or a shared high-level goal is not sufficient. Returning no recurring themes is normal.

For discussion-derived facts, the isolated story pass records the exact supporting HN comment IDs. A claim backed by one comment must remain attributed to one commenter; synthesis is instructed not to upgrade it to "commenters" or an unqualified fact. Story-level and report-level scope guards also soften unsupported broad quantifiers, so version or branch coverage cannot silently become prevalence across installations, users, projects, or sites.

Temporal consistency is guarded at both story-analysis and final-synthesis stages. Generated calendar years are retained only when the same year appears in the supporting evidence; unsupported editorial date-stamping such as an invented year in a content-opportunity title is removed rather than replaced with another assumed year.

Historical mode can now identify recurring themes across separate dates and distinguish them from concentrated spikes. It still does not claim that a topic is growing or declining unless the supplied chronological evidence directly establishes that direction.

## Failure handling

Decodo Web Data API HTTP 429 responses are treated as potentially temporary: the integration retries at most twice with bounded backoff, honors a `Retry-After` response header up to a 30-second cap, and shares a cooldown across concurrent page requests so retries do not immediately repeat as a burst. Other HTTP failures, including invalid credentials, are not retried. If rate limiting continues after the retry budget is exhausted, the page is marked failed and the research run continues with available HN evidence. Retries can increase request counts and run duration; they do not guarantee that an upstream limit clears.

An external URL can be unavailable, unsupported, empty, fail to retrieve, or retrieve successfully while yielding unusable source content. The research run continues using the HN submission and discussion. External retrieval/usability state is preserved in the saved story record and displayed in the report. When every requested external page fails with a Decodo authentication/configuration error, the backend persists a run-level source-enrichment warning; the report renders it prominently with a direct link to the editable Decodo credential in Settings and Markdown/JSON exports preserve it. The run remains usable as an HN-only report rather than aborting.

A failed individual story-analysis call falls back to a minimal evidence-safe record rather than aborting the whole run. Structured LLM stages retry once when they return malformed or incomplete JSON. Final synthesis has a larger first-pass output ceiling plus stricter section/count limits so normal runs should finish without max-token retries. The backend logs the failure and any provider stop reason before retrying with a stricter request for shorter valid JSON.

## Local services

Compose runs MongoDB only. Hacker News retrieval uses the public API directly. Decodo and LLM credentials can be saved from the Settings UI; saved credentials override the corresponding environment variables at runtime, while `.env` remains the fallback/bootstrap path. Secret fields are excluded from normal Mongoose selections and are never returned by the Settings API. Settings also exposes backend connection tests for Anthropic, OpenAI, Gemini, and Decodo (the Decodo test performs a small `example.com` scrape).


## UI theme

The frontend defaults to an HN-inspired dark palette: `#ff6600` is the primary/link accent, backgrounds use warm charcoal rather than blue-black, metadata uses warm gray, and active navigation/filter states use muted orange surfaces. Light mode mirrors Hacker News' warm `#f6f6ef` background while preserving the same orange accent.


## Monitor creation

A monitor can be created without triggering an immediate research run. The frontend also offers a separate create-and-run-now path. Both persist the same monitor plan; scheduled execution continues to use the stored `nextRunAt`.

Each persisted research query records its run origin (`manual`, `scheduled`, or `manual-monitor`). Monitor-triggered runs also snapshot the monitor name so History can identify automatic reports even if the monitor is later renamed or deleted; older saved runs fall back to the current monitor name when available.


## Desktop density

The ordinary application pages use a compact desktop layout so Research, loading/progress, History, Monitors, Settings, and Dashboard fit comfortably in a typical laptop viewport. Long report pages intentionally retain document-style spacing and scrolling.
