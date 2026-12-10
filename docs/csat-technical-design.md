# CSAT Survey Portal — Technical Design

**Version 1.0 · ServiceNow Service Portal · Global scope**

---

## 1. Purpose

Lets an internal user raise a Customer Satisfaction survey against a customer
account from a Service Portal page, choosing who receives it and when, while
the platform's own survey engine does the actual delivery and response
capture. Every send is written to an audit table.

The solution deliberately uses **native ServiceNow surveys**
(`asmt_metric_type` / `asmt_assessment_instance`) rather than a bespoke
questionnaire, so responses land in the standard assessment tables and are
available to the standard survey reporting.

---

## 2. Architecture

```
Service Portal  /csat
├── csat_home        → widget csat-survey-request    (raise a request)
└── csat_requests    → widget csat-survey-requests   (list all requests)
                              └── embeds widget-data-table

Widget server script
        │  (no REST hop; $sp server script calls the include directly)
        ▼
CSATSurveyService  ── script include, all business logic
        ├── SNC.AssessmentCreation      → creates asmt_assessment_instance
        └── CSATSurveyNotification      → fires notification events

Data
├── u_x_csat_survey_request        request header
├── u_x_csat_survey_request_user   recipients (M2M)
└── u_x_csat_survey_execution      per-recipient audit row

Automation
├── BR  CSAT Survey Request - Process on Submit   (request → active)
├── BR  CSAT Survey - Notify on Submission        (instance → complete)
└── Job CSAT Survey Request - Scheduled Runner    (daily, recurring sends)
```

Everything is created in the **global** scope. A scoped application was
deliberately avoided: it forces its own Default update set that cannot be
merged with a global one, and it prefixes every table name with the scope
(`x_csat_survey_u_x_csat_survey_request`), which breaks references.

---

## 3. Data model

### 3.1 `u_x_csat_survey_request`

| Column | Type | Notes |
|---|---|---|
| `u_number` | String | Reserved, not currently populated |
| `u_company` | Reference → `core_company` | Mandatory |
| `u_metric_type` | Reference → `asmt_metric_type` | Survey definition |
| `u_recipient_mode` | Choice | `primary_user`, `selected_users` |
| `u_schedule_frequency` | Choice | `immediate`, `every_30_days`, `every_60_days` |
| `u_state` | Choice | `draft`, `active`, `paused`, `completed`, `cancelled` |
| `u_next_run` | Date/Time | Next scheduled execution |
| `u_last_run` | Date/Time | Last execution |
| `u_requested_by` | Reference → `sys_user` | Who raised it |
| `u_notes` | String (4000) | Free text for audit |
| `u_active` | Boolean | Picked up by the scheduled job |

### 3.2 `u_x_csat_survey_request_user`

| Column | Type |
|---|---|
| `u_survey_request` | Reference → request |
| `u_user` | Reference → `sys_user` |

Both recipient modes write rows here. `getRecipients()` reads only this table,
so no code path can fan out to an entire company.

### 3.3 `u_x_csat_survey_execution`

| Column | Type | Notes |
|---|---|---|
| `u_survey_request` | Reference → request | |
| `u_user` | Reference → `sys_user` | Recipient |
| `u_metric_type` | Reference → `asmt_metric_type` | |
| `u_assessment_instance` | Reference → `asmt_assessment_instance` | Populated on success |
| `u_status` | Choice | `pending`, `success`, `failed`, `skipped` |
| `u_message` | String (4000) | Outcome detail |
| `u_scheduled_for` | Date/Time | |
| `u_executed_on` | Date/Time | Drives the cooldown |

One row per recipient per run. This is the audit record and the source of
truth for the 90-day rule.

> **Column naming.** ServiceNow prefixes new columns on a global custom table
> with `u_`. Choice lists must be attached to the stored name
> (`u_recipient_mode`), not the logical one, or the list view shows raw values.
> `deploy-csat-app.js` resolves the real column via `resolveElement()`.

---

## 4. Server logic — `CSATSurveyService`

| Method | Responsibility |
|---|---|
| `getCompanies(term, limit)` | Active companies (`u_active=true`), optional name search, capped |
| `getSurveyTemplates()` | Active surveys with `immediate_only` and `published` flags |
| `getPrimaryContact(companyId)` | Resolves `u_primary_billing_contact` (an email) to a user and validates them |
| `checkPortalAccount(userGr)` | Active, not locked out, not web-service-only, not integration, has email |
| `getCooldown(userId)` | Last successful send and days remaining in the 90-day window |
| `getUsersByCompany(companyId)` | Users with `eligible` / `reason` decorations |
| `createSurveyRequest(payload)` | Validates, writes request + recipients, activates |
| `executeRequest(requestId)` | Sends to each recipient, advances the schedule |
| `processDueRequests()` | Scheduled job entry point |
| `getRequestSummary(requestId)` | Result payload including per-recipient outcomes |
| `hasField(table, element)` | Dictionary probe so customer-specific fields are optional |

### 4.1 Survey creation

```js
var result = String(new SNC.AssessmentCreation()
    .createAssessments(metricTypeId, '', userId) || '');
var instanceId = result.split(',')[0];

if (!/^[0-9a-f]{32}$/.test(instanceId))
    return this._finalizeExecution(execId, 'failed',
        this._explainCreateFailure(result, metricTypeId));
```

Two behaviours worth knowing:

**The source record must be empty.** Passing the CSAT request `sys_id` as the
second argument makes the platform evaluate question conditions against the
metric type's own table, which does not match, and it returns `noquestions`.
An empty source still produces a distinct instance on each call, so recurring
schedules work.

**The return value is not always a sys_id.** It returns words such as
`noquestions` or `not_available` on failure. Anything that is not a 32-character
hex string that also resolves to a real record is treated as a failure and
translated into a readable message. Without this check a Draft survey silently
recorded a successful send that never happened.

### 4.2 Rules enforced server-side

| Rule | Enforcement |
|---|---|
| Company must be active | `getCompanies` filters `u_active=true` |
| Survey must be published | `createSurveyRequest` rejects Draft before writing anything |
| Immediate-only surveys | Frequency coerced to `immediate` for the two named surveys |
| Primary user eligibility | `getPrimaryContact` must return `eligible` |
| 90-day cooldown | `_sendSurveyToUser` re-checks per recipient at send time |
| Excluded support groups | Accounts whose `core_company.u_support_group` includes a group named in `csat.excluded_support_groups` (default `TAOPod`) are left out of `getCompanies`, refused by `createSurveyRequest`, and cancelled by `executeRequest` with no survey sent. Checked at each step, so accounts that join the group later are excluded too. Case surveys are not affected |
| Excluded partners | Partner accounts named in `csat.excluded_partners` (default `ATT TAO Partner`) and every `customer_account` whose `account_parent` is one of them are excluded the same way, whatever their support group. Lookups bypass the CSM query rules |

The UI applies the same rules for feedback, but the server is authoritative —
the scheduled job and any API caller pass through the same checks.

---

## 5. Notifications

| Trigger | Mechanism |
|---|---|
| Survey assigned | Platform dispatch rules fire `assign.send_survey` / `record.send_survey` when the instance reaches `ready`, driving the stock **Survey Invitation** notification |
| Survey assigned, `notify_user` off | `CSATSurveyNotification.notifyAssigned()` raises the event itself, so the portal always notifies |
| Survey submitted | BR on `asmt_assessment_instance` (state → `complete`, `trigger_table = u_x_csat_survey_request`) raises `csat.survey.submitted` |

Two notifications listen on `csat.survey.submitted`:

- **CSAT Survey Submitted - Thank You** → respondent (`recipient_fields = user`)
- **CSAT Survey Submitted - Requestor** → requestor (`event_parm_1 = true`)

> Both must have `generation_type = event`. The default `engine` value causes
> the notification engine to ignore `gs.eventQueue` events entirely: the event
> is marked processed and no email is produced.

> `GlideEmail` is not usable from the scoped/REST execution context — it throws
> `JavaAdapter requires at least one argument`. Notification records are used
> instead.

### 4.2.1 Why the survey list can fall back

The portal offers the surveys named in `csat.portal.survey_names`, matched on
name. Names are what the business configures, but they are a weak join across
instances: a migration that carries the property without the renamed survey
definitions leaves the filter matching nothing.

That used to render an empty dropdown with nothing to explain it. Now a filter
that matches no active survey is ignored — every active survey is offered, each
flagged `outside_filter`, and the form shows a warning naming the property. The
condition is also logged with `gs.warn`.

`scripts/diagnose-csat.js` reports the mismatch directly, listing the
configured names that are missing and the surveys actually present.

## 4.3 Per-survey cooldown and send timing

**The 90-day window runs per survey.** `getCooldown(userId, metricTypeId)`
filters the execution log by survey, so each survey carries its own window and
a recipient asked about a complex resolution can still receive the scheduled
relationship survey. Called without a survey it falls back to the portal-wide
behaviour, which the reporting probes still use.

This is why the request form asks for the survey before the recipients:
`getUsersByCompany` and `getPrimaryContact` both take the survey, and the
widget reloads both lists whenever the company or the survey changes.

**Recipients are checkboxes.** `u_recipient_mode` gained a third choice,
`both`, and `createSurveyRequest` merges the primary contact with the named
users, deduplicating in case the contact also appears in the list.

**Scheduled sends wait for a good moment.** Recurring sends are held to
Tue/Wed/Thu between 09:00 and 11:00 in the recipient's local time; Monday,
Friday and the weekend are avoided. Immediate sends are never held, because the
requester is asking for them to go now.

| Method | Responsibility |
|---|---|
| `sendWindowTimeZone(requestGr)` | The recipient's timezone, falling back to the instance default |
| `isWithinSendWindow(when, tz)` | Whether a moment is inside the window |
| `nextSendWindow(when, tz)` | The first moment from `when` that is |
| `scheduleNextRun(requestGr, from)` | Applies the window to recurring requests only |

`processDueRequests` also re-checks on the way through, so a request that comes
due outside the window — because it was scheduled before this rule existed, or
the job was held up — is pushed to the next slot instead of sending.

The scheduled job runs **hourly** rather than daily for this reason: a daily job
cannot reliably land inside a two-hour window.

> Only about 2% of user records carry a timezone, so the instance default
> usually applies. Where recipients span timezones the window is judged in the
> first one found, since `u_next_run` is a single value on the request.

## 5.0 Customer-facing survey label

The survey definitions are named for internal use — **Managed Network Services
Survey - Manual** and **- Schedule** — and that split describes how the survey
was raised, which means nothing to a recipient. Customer-facing email therefore
uses a fixed label, **How did we do?**, instead of `${metric_type}`:

| Notification | Audience | Label |
|---|---|---|
| CSAT Survey Invitation | Customer | How did we do? |
| CSAT Survey Submitted - Thank You | Customer | How did we do? |
| CSAT Survey Submitted - Requestor | Internal | `${metric_type}` |

The internal alert deliberately keeps `${metric_type}`: without it a requester
cannot tell which survey a response belongs to.

The label has to be applied in two places, because the template name reached
the email by two routes. The subject used `${metric_type}` directly. The body
picked it up through the note, which the request form seeds — so
`applyNotesPrefix` now seeds **How did we do? -** and recognises previously
seeded template names, so switching survey never strands an old label.

`CUSTOMER_FACING_LABEL` is defined in `deploy-csat-email-template.js`,
`deploy-csat-notifications.js` and the request widget's client script.

### 5.0.1 Copying the IEM escalation mailbox

Every survey invitation copies `iem_escalation@appdirect.com`.

Notifications have no CC field — `recipient_users`, `recipient_fields` and
`recipient_groups` all address To — so the copy is added through the email
object from a mail script, `csat_add_iem_cc`, referenced in the invitation
body. It prints nothing, so the body is unchanged.

The address is read from the **`csat.iem.cc_email`** property rather than
hardcoded, so it can be changed, extended to several comma-separated
addresses, or emptied to switch the copy off, without a deployment. The deploy
seeds it only when absent, so a later run never overwrites what the business
has set.

Verified on a generated message rather than in the script alone:

```
Subject: How did we do? - we would value your feedback
To     : <recipient>
CC     : iem_escalation@appdirect.com
```

> The copy is on the invitation only. The submission thank-you and the internal
> requestor alert are separate notifications and are not copied.

### 5.1 White-label survey links

Many partners resell the service under their own brand and their customers reach
the portal on the partner's domain rather than on the ServiceNow hostname. The
`survey.link.whitelabel` property maps a partner name to that domain and is
already used by the case-triggered invitation; CSAT invitations now honour it
too, so a recipient never sees another brand's hostname.

`CSATSurveyService.getSurveyLink(instanceId, companyId)` resolves the host:

1. Load the recipient's account and read its `account_parent` — the partner.
2. Look the partner name up in the property. Accounts that are themselves the
   partner, or that sit under a parent with no domain, fall back to matching on
   their own name.
3. Use that domain if found, otherwise `glide.servlet.uri`.

Only the host changes. The survey page is `csat?id=take_survey` for everyone, so
there is a single survey experience regardless of brand.

The mail script calls `getSurveyLinkForInstance(current)`, which resolves the
account from the instance's `trigger_id` back to the CSAT request.

Nothing about this is required for the portal to work. A missing property,
malformed JSON, an instance with no `customer_account` table, or a recipient
outside the map all fall back to the instance URL; malformed JSON is logged
rather than thrown, so a bad edit cannot break the invitation email.

---

## 6. Portal branding and the survey landing page

**Theme.** The portal is titled *Network Operations CSAT Survey* and has its own
theme of the same name, with the header set to `#011B58` through
`$navbar-inverse-bg` — the stock header renders as a Bootstrap inverse navbar,
so that variable drives its background.

The theme is a **copy** of whatever theme the stock `/sp` portal uses, taken at
deploy time, rather than an edit of it. The stock theme is shared with the
knowledge, Tao and configuration portals on this instance, so recolouring it
would have repainted all of them. Copying also inherits the header, footer and
typography, so only the colour differs.

Verified in the compiled output rather than the source variables: the CSAT
portal resolves to `.navbar-inverse { background-color: #011B58; }` while `/sp`
is unchanged.

**Landing page.** The stock survey widget opens on an introduction screen with
a *Get Started* button. Cloning the widget to remove it was unnecessary: the
screen is already conditional on the survey's own **Do not show survey
introduction notes** field, which `SPSurveyAPI.loadSurvey` passes to the widget
as `not_show_intro_note`, and the widget's controller reads:

```js
// Skip introduction note page
if (c.data.not_show_intro_note == 'true')
    c.state = 0;
```

Setting that field on the two portal surveys therefore sends recipients
straight to the first question and leaves every other survey on the instance —
including Closed Case Survey — on its existing behaviour. `scripts/configure-survey-landing.js`
applies it.

The introduction text is left stored but unrendered, so clearing the field
restores the landing page without having to rewrite it.

## 6.2 Portal widgets

### `csat-survey-request`

Server script exposes three actions — `searchCompanies`, `loadCompany`,
`createRequest` — and returns templates, schedule options and the cooldown
length on first load.

Client controller handles the debounced company typeahead (300 ms), the
recipient picker with filter and chips, schedule narrowing for immediate-only
surveys, a confirmation step showing the recipient count, and the post-submit
dialog.

### `csat-survey-requests`

Wraps `widget-data-table` via `$sp.getWidget()` rather than reusing the stock
`list` page.

> The stock page uses `data-table-from-url`, which hardcodes
> `data.show_new = true` with no option to disable it. `widget-data-table`
> reads `show_new` from its options, so embedding it and leaving that unset
> removes the stock **New** button. The page then supplies **New Survey
> Request**, which opens the request form instead of an empty record.

### `csat-survey-report`

Server script exposes `run` and `pdf`; both delegate to `CSATSurveyReport`.
`run` returns the result rows, the summary, the per-account and per-survey
breakdowns, and the Excel export URL for the filters just used.

Filter options are limited to surveys the portal is configured to send, read
from the same `csat.portal.survey_names` property as the request form, so the
report never offers a survey the portal cannot raise.

### `csat-dashboard`

The Survey Management Dashboard (`/csat?id=csat_dashboard`, menu item
**Dashboard**), shown to the same "CSAT Survey Admins" audience as the
Results page. Deployed by `scripts/deploy-csat-dashboard.js`; all numbers
come from `CSATDashboard`.

One page. The Method filter defaults to **All methods** and can narrow it to
one method. A method is a fixed set of surveys (`metric_type`), whatever raised
them:

| Method | Surveys |
|---|---|
| Case Auto CSAT | those named in `csat.dashboard.case_surveys` (default `Closed Case Survey`) |
| CSAT Manual Tool - Manual | Managed Network Services Survey - Manual |
| CSAT Manual Tool - Schedule | Managed Network Services Survey - Schedule |

Only these surveys are counted, including in the exports and the platform
links. An unknown method shows All methods; old `?program=case` links open
Case Auto CSAT.

The date range filters on when the survey was sent (`sys_created_on`), in
the viewer's time zone. It is charted by month, or by year for "All time" and
ranges over two years.

The satisfaction score uses the answers to rating-scale questions (scale and
numericscale), including questions since taken off a survey. "Satisfied" is
the share of answers in each question's top two options (4 or 5 on 1 to 5),
and the average is the mean answer value. Every answer weighs the same, so the
method with the most responses carries the most weight. The By method table
shows the same score for each method, and its method names narrow the page to
that method.

Exports follow the filters last applied:

| Format | Produced by | Contents |
|---|---|---|
| CSV | Browser, from the `export` action | One row per survey sent: number, survey, method, account, case number or requester, recipient, status, sent, due and taken dates, and one column per question |
| Excel | Browser, as a real `.xlsx` (a minimal workbook in an uncompressed zip) | A Summary sheet (score, tiles, trend, by method, answer distributions) and a Surveys sheet with the CSV rows |
| PDF | `sn_pdfgeneratorutils.PDFGenerationAPI`, attached to the requesting user and replacing their previous one | The dashboard with bar charts, and the latest 500 responses with their answers |

CSV and Excel are capped at 10,000 surveys; the page says so when the cap is
hit. Excel is built in the browser because the platform exporter only exports
fields of one table, so it couldn't include the account or the answers.
Questions with the same name share a column. A skipped question
(`actual_value` -1) is left blank.

| Section | Source |
|---|---|
| Tiles and status chart | instances counted by `state`: complete = responded, ready/wip = awaiting, canceled/expired |
| Sent vs responses | instances by sent month beside completed instances by `taken_on` month |
| By method | instances by `metric_type` and `state`, mapped to their method, with each method's score |
| How people answered | `asmt_metric_result` for rating questions (scale, numericscale, boolean, choice), counted per `metric_definition`; the average uses each option's value. An answer whose option was deleted counts towards the current option with the same value. Answers that match no current option (such as the old 0 on New Numeric Scale) are left out of the counts, the average and the exports, and the page shows how many |
| Latest comments | `asmt_metric_result.string_value` for string questions |
| Latest responses | the 25 most recent completed instances, with their method and the case account or CSAT request company; sortable by method, taken date, account and rating |

Closed Case Survey asks the same questions as the Managed Network Services
surveys: "Overall Service Quality" (required, Very Satisfied to Very
Dissatisfied, 5 to 1) and the optional "Additional Comments". They are loaded
with `node scripts/load-survey-questions.js docs/case-survey-questions.json
--apply`, which deactivates the earlier "New Numeric Scale" question. Its
answers stay on the dashboard, marked "No longer asked". Surveys already sent
keep the questions they were sent with.

The "Open in the platform" links open the same filters as
`asmt_assessment_instance` and `asmt_metric_result` lists.

---

## 6.3 Report exports

The report exports to PDF, Excel and CSV. Each takes a different route because
each has a different constraint.

| Format | Produced by | Why |
|---|---|---|
| CSV | Browser, from rows already returned | No round trip and no re-query |
| Excel | Platform list exporter (`.do?XLSX`) | A genuine workbook, and it applies the caller's own read access |
| PDF | `sn_pdfgeneratorutils.PDFGenerationAPI` | Carries the summary and breakdowns, not just detail rows |

**Excel.** `CSATSurveyReport.getExcelUrl()` renders the active filters as an
encoded query and points the platform's own XLSX exporter at
`u_x_csat_survey_execution`. Nothing is assembled by hand, so the file is a real
`.xlsx` and the rows respect the reader's access to the underlying records.

The encoded query mirrors the in-script filtering, including the case where an
execution has no assessment instance at all:

```
u_status=success
  ^u_assessment_instance.state!=complete
  ^ORu_assessment_instanceISEMPTY
```

A dot-walked `!=` drops rows whose reference is empty, so the `ORISEMPTY` clause
is required for "awaiting reply" to match what the report shows on screen.

**PDF.** `generatePdf()` renders the same figures to HTML and converts them.
The generated file is attached to the requesting user's own `sys_user` record,
which keeps one person's exports out of everyone else's view, and each export
purges that user's previous one so attachments do not accumulate.

The download URL returned is `/api/now/attachment/<sys_id>/file` rather than
`/sys_attachment.do?sys_id=`, because the latter redirects to `navpage.do`
instead of serving the file. The REST endpoint responds with a
`Content-Disposition: attachment` header, so the client triggers it through a
hidden link and the report page stays put.

This is the only part of the solution that depends on a plugin. If **ServiceNow
PDF Generation Utilities** is inactive the report and the other two exports are
unaffected and the PDF button reports the failure. Preflight checks for it.

---

## 7. Scheduled processing

`CSAT Survey Request - Scheduled Runner` (daily) calls `processDueRequests()`,
which selects requests where `u_active = true`, `u_state = active` and
`u_next_run <= now`, then runs `executeRequest()` on each. After a run:

- `immediate` → state `completed`, `u_next_run` cleared
- `every_30_days` / `every_60_days` → `u_next_run` advanced, state stays `active`

The 90-day cooldown is applied on every run, so a 30-day recurring request will
skip recipients until they become eligible.

> `sysauto_script` is data rather than metadata, so the job is **not captured in
> update sets**. Create it on the target by running `deploy-csat-app.js`, or add
> it manually.

---

## 8. Deployment

Everything is defined in code under `servicenow/` and applied by idempotent
scripts in `scripts/`. Credentials come from `.env`, or another file via
`ENV_FILE`. Every deploy script prints its target before writing.

```bash
cp env.example .env.target
ENV_FILE=.env.target npm run preflight:csat
ENV_FILE=.env.target npm run updateset:begin "CSAT Survey Portal"
ENV_FILE=.env.target npm run deploy:csat
ENV_FILE=.env.target npm run updateset:complete
```

| Script | Creates |
|---|---|
| `deploy-csat-app.js` | Application menu, tables, columns, choices, script includes, business rule, scheduled job |
| `patch-csat-app.js` | Re-pushes server-side scripts |
| `deploy-csat-notifications.js` | Event, notifications, submission business rule |
| `deploy-csat-portal.js` | Widgets, pages, layout, portal, menu |

Outbound email is never enabled implicitly. Pass `--enable-email` to
`deploy-csat-notifications.js` when the target is ready to deliver mail.

### Update set capture

ServiceNow records changes against whichever set is current for the deploying
user, including REST writes. Two behaviours to watch:

- Creating a scoped application switches the current set to that application's
  Default. `npm run updateset:adopt` pulls stray changes back.
- Idempotent re-runs do not re-save unchanged records, so nothing new is
  captured. To rebuild a set, changes must be moved rather than re-deployed.

---

## 9. Dependencies and assumptions

| Dependency | Consequence if absent |
|---|---|
| Service Portal plugin | No theme to inherit; deploy fails |
| Survey definitions, **Published**, with questions | Sends return `not_available` / `noquestions` |
| Active notification on `assign.send_survey` or `record.send_survey` | No invitation email |
| `glide.email.smtp.active = true` | Notifications logged to `sys_email` but never delivered |
| `core_company.u_active` | Filter skipped; all companies listed |
| `core_company.u_primary_billing_contact` | Primary User mode reports it is not configured |
| Users with company and email | Requests produce no recipients |

The last two are customer-specific fields. `hasField()` probes the dictionary
first so the solution degrades cleanly on instances without them.

`npm run preflight:csat` checks all of the above and separates blockers from
warnings.

---

## 10. Known constraints

**Synchronous sending.** `executeRequest` sends in-line. Roughly 17 seconds for
143 recipients. Fine at current volumes; move to a background job if
significantly larger accounts are expected.

**Cooldown is portal-wide.** It counts any successful send from this portal for
that user, regardless of survey definition. A user cannot receive two different
CSAT surveys within 90 days.

**Primary contact is matched by email.** `u_primary_billing_contact` is a string.
If no `sys_user` has that email, the mode reports it cannot resolve. A reference
field would be more robust.

**Request numbering.** `u_number` exists but is not populated; records are
identified by sys_id in the UI.

**Integration users cannot be used for UI testing.** ServiceNow blocks them from
the portal with *"Only interactive users are allowed to access UI"*.
