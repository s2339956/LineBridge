# Persistent message search

LineBridge stores every successfully captured message from **monitored, designated chats** in the local SQLite database. By default there is no age limit; an administrator can set [how many days each account's messages are kept](#archive-retention-limit). There is no count limit. Disabling monitoring stops new captures; removing a chat designation keeps its archive but immediately removes AI access to it. Removing an account deletes that account's messages and index entries. The local administrator can also [delete one chat's archive](#deleting-one-chats-archive).

Account removal also overwrites the deleted ciphertext in `bridge.sqlite` and empties its WAL. This is complete only for messages archived since this behavior was added: SQLite may already have left fragments of older messages in unused space, even if they were never deleted, and removal does not find those. If another program holds the database open, the removal still succeeds, but the dashboard warns that old ciphertext may remain until that program closes and LineBridge restarts. Removal also does not clean residue from earlier deletions, copies or backups of the data directory, or `backups/before-archive-*.sqlite` snapshots. Keyed index fragments of removed messages are no longer searchable, but can remain in the index until SQLite merges its segments. Overwriting works at the database-file level; it cannot erase older blocks kept by an SSD or by filesystem snapshots.

The monitor waits for the message and its index to commit before acknowledging capture or advancing the LINE checkpoint. Failed writes roll back and cause the listener to retry. Upstream account/chat/message identifiers deduplicate replayed messages. SQLite uses WAL and `synchronous=FULL`.

## Deleting one chat's archive

In the dashboard, open a chat under **聊天室** and choose **刪除本機封存**. It works whether or not the chat is designated or the account connected. The dialog shows the chat name and message count; confirming permanently deletes the messages counted there, while messages that arrive afterwards stay. Only a local administrator can do this: the gateway API, MCP and CLI have no delete operation. The deletion affects neither LINE nor existing backups, and the disk-residue behavior and limits described above for account removal apply here too.

LineBridge keeps the account, chat and message ID of each deleted message, without its text, sender or time, so a replay, refresh or later monitoring cannot archive it again. These records are removed with the account. Reads that show live messages straight from LINE may still show a deleted message, but do not store it. Deleting changes no designation, grant, receiver cursor or send receipt, and sequence numbers are never reused; `monitor.lastSequence` is the newest remaining message, so it can decrease. The audit log records the account, chat, outcome and number deleted.

## Deleting derived knowledge data

**Privacy and limits.** The local administrator can review all items. Two hosts using the same token share its drafts. Keep separate tokens for independent clients. Removing data applies to the active archive and service. Clipboard contents, exports, external copies already retrieved and old backups remain outside that operation. Check `walCleared` because a busy WAL can retain older ciphertext. This release was exercised with synthetic data on macOS ARM64. Native Windows and Linux validation is pending.

The dashboard's knowledge panel can clear one chat's derived knowledge items,
processing progress, commit receipts and writer approvals after a preview and
explicit confirmation. It does **not** delete archived LINE messages, source
sequences, chat designation, send receipts or data from another chat. The
operation also disables that chat's automatic knowledge processing and resets
its knowledge settings to their safe defaults. There is no knowledge-clear
operation in the gateway API, MCP catalog or CLI data client.

Deleting an archived source message through chat-archive deletion or retention
cleanup can cascade to knowledge items that cite it, together with their
progress and commit receipts. This is a consequence of the source relationship,
not a LINE deletion; live reads may still show the upstream message, and the
message is not archived again after local deletion. Scope and account-level
verification-code masking still apply when knowledge messages or cited sources
are returned, so a masked response is not a way to recover the original code.

The service encrypts titles, amounts, descriptions, editing history and other free text with the existing vault. Room and owner identifiers, classification, status, window, sequence links and revision metadata support access checks and filtering. Each external draft depends on every input in the prepared batch, even messages outside its displayed citations. Deleting a dependency invalidates those items and resets the affected room’s progress so enabled schedules can review surviving messages. A schedule starts at the current day or Monday of the current week when enabled. It checks for additional work about once per minute while idle. Bulk processing, system debug events and the security audit trail each retain up to 2,000 entries.

The stopped-service offline backup includes the knowledge tables in the
encrypted SQLite data and requires the matching vault key. Keep the database
and key together and private. Clearing the current chat does not rewrite,
delete or sanitize any existing backup, including older snapshots; an older
snapshot is an independent point-in-time copy and may not contain knowledge
records created later. Follow [offline backup](CLI.md#offline-backup-commands)
and [upgrade backup and rollback](PACKAGING.md#upgrade-backup-and-rollback)
before any destructive archive or derived-data operation.

## Archive retention limit

Under **監控**, **封存保留 … 天** sets how many days the selected account's archived messages are kept: a whole number from 0 to 3650. The default, 0, keeps everything, and so does a stored value that cannot be read or is invalid. Age counts from when the message was **archived on this computer** (`receivedAt` in events), not from LINE's message time, which can be missing.

Turning the limit on or shortening it first shows how many messages it would delete now. Confirming saves it and deletes only the messages counted there; if the archive or the limit has changed, or the preview is over an hour old, the change is refused and you preview again. Raising the limit or setting 0 needs no confirmation and deletes nothing. **Back up the data directory first: deletion cannot be undone and later runs do not ask again.**

While the service runs, it then deletes expired messages by itself for every account with a limit, connected or not: first one hour after start, then hourly, in small batches. Setting 0 stops a running clean-up at its next batch. Any other change ends the current run for that account, and the new limit applies from the next run. A failed clean-up is recorded and retried in the next run.

**The computer's clock decides.** If it is set far ahead, messages are deleted early, and correcting it does not bring them back. An unusable clock deletes nothing, and messages whose archive time is in the future, unreadable or before the year 2000 are kept.

The rules for [deleting one chat's archive](#deleting-one-chats-archive) apply here too: deleted messages are not archived again, sequence numbers and receiver cursors do not change, and LINE and existing backups are unaffected. The records that prevent re-archiving remain until the account is removed. If another program has the database open, overwritten content may stay in the WAL until a later run or restart. The audit log records limit changes and, for each run that deleted something, only the account and count.

Only the dashboard can preview or change the limit; no gateway API, MCP tool or CLI data command can. They can see it: `retention` in `accounts[].monitor` and in event results is the number of days, or `null` for no limit, and `monitor.retentionPolicy` is `days_since_archived` or `until_account_removed`. Upgrading adds an index on archive time, which can lengthen the first start with a large archive.

## Manual Talk reconciliation

Archive search reads local data. To compare it with LINE, an authorized local administrator opens **監控 → Talk 收訊品質與人工對帳**. Neither a stale poll nor an AI request can start this operation. There is no CLI, MCP or AI gateway command for it.

Choose one designated Talk direct or group chat with a confirmed `coverageSince`. LINE reads and controlled tests require a connected, monitored account. OpenChat is excluded. Demo accounts use sandbox data only.

### Check IDs without changing the archive

In **歷史訊息比對**, explicitly consent to reading the latest page including messages before monitoring started. **比對歷史訊息** reads up to 100 messages once, with a 15-second limit. It compares IDs within the selected account and chat, without decrypting messages, writing archive rows or issuing a backfill confirmation. The result contains counts and timings, without bodies or ID lists.

- `matched` and `missing` partition the distinct IDs returned by LINE. Repeated IDs on the page count separately as `duplicates`. Monitoring start affects backfill eligibility only. For example, all six messages in a page can be both `beforeStart` and `matched`.
- `localTotal` counts local rows whose message times fall between the page's earliest and latest valid, non-future LINE times, inclusive. `localOnly` counts distinct IDs in that range absent from the page. Both are unavailable if the page has no valid time. A page boundary can split messages with identical timestamps. A local-only ID does not establish deletion on LINE, and equal counts do not establish identical IDs.
- `eligibleBackfill` counts missing IDs that pass the time, retention and deletion checks. They still require a preview to confirm readability. `blockedBackfill` counts the remaining missing IDs. Exclusion reasons can overlap. A matched message's delay runs from its LINE timestamp to the local archive timestamp. Negative differences are counted separately and excluded from delay percentiles.

### Preview and save eligible messages

1. **預覽對帳** reads the latest page from LINE once (at most 100 messages, 15 seconds per read). It reports the lower time bound, checked and matched counts, eligible missing messages and exclusions. The preview stores no message bodies and writes no archive rows.
2. Verify the chat and counts. To save eligible messages, tick the consent box and press **確認補存** within 120 seconds. The single-use confirmation triggers a second read of the latest page. The preview must still be valid when that read finishes. Changes to the session, scope, retention, page contents or eligibility invalidate it. If it expires, fails or the outcome is uncertain, preview again before deciding whether to proceed.

Each candidate needs a valid, non-future **LINE message time** at or after both the chat's monitoring start and any current retention cutoff. Normal [retention cleanup](#archive-retention-limit) still uses local archive time. Duplicates, locally deleted or pruned messages, unreadable messages and invalid timestamps are excluded. A message from the wrong chat invalidates the page. The check never substitutes cached messages, downloads media, sends messages or marks them read.

The service saves eligible messages with the existing encryption, deduplication, search index and audit record in one transaction. A failed transaction rolls back the batch. Reconciled messages can have new archive sequences and older message times. Existing read grants and masking apply. Reconciliation leaves grants, receiver cursors, `lastSuccessAt` and `gap` unchanged. Even zero missing messages cannot establish complete reception. This operation cannot retrieve older pages or restore deleted history. Existing backups remain independent snapshots. Protect the database and vault key together and [create and verify an offline backup](CLI.md#offline-backup-commands) before changing retention or deleting data.

### Inspect reception timing

**逐筆收訊延遲** reads the local archive in descending sequence order, 30 rows at a time in the dashboard. `lagMs` is archive time minus LINE message time when both are available. Clock skew can produce a negative value. Backfill can produce a large delay. Neither value isolates network latency.

New live inserts can provide stage samples after durable cursor acknowledgment. A sample includes poll start, response arrival, decryption start and duration, estimated IPC (capture round trip less database time, floored at zero), database transaction duration and commit time, and the batch's cursor acknowledgment duration and completion time. These intervals can overlap. Missing or expired samples and older archives have `stages: null`. A busy database can drop diagnostics without undoing reception. Stage samples with bounded timings and fixed outcome labels are linked by archive sequence, expire after 30 days, and are capped at 10,000 per account. Cleanup runs in batches. Deleting an archived message also removes its sample. These limits do not expire the messages themselves.

When the LINE timestamp predates the poll that returned the message and a previous poll is known, `stages.recovery` can provide context in any [Talk recovery mode](CLI.md#talk-recovery). Older samples can still show other stages without this section.

| Field | Reading the sample |
| --- | --- |
| `crossPollDelayMs` | Start of the returning poll minus LINE message time. A message timestamped 12:00:05, returned by a poll starting at 12:00:35 and archived at 12:00:36, has a 30-second cross-poll delay within 31 seconds of archive lag. Do not add the two. |
| `previousPollStartedAt`, `previousPollEndedAt`, `previousPollOutcome` | Previous request's start and end in Unix milliseconds and its outcome (`success`, `idle`, `failed` or `interrupted`). |
| `revisionAdvancedAt` | First observed lead in account progress in Unix milliseconds, or `null` when unknown. Other chats and control events can advance the account. This does not date a specific message. |
| `retryWaitMs`, `recoveryReason` | Actual time spent waiting to retry, in milliseconds. The reason distinguishes normal polling (`normal`), ordinary retry (`retry`), a fresh HTTP 410 confirmation (`http_410_ahead`) or progress seen after a timer or send hint (`progress_ahead`, `send_ahead`). |

Clock skew can also explain a cross-poll interval. These observations cannot establish message loss. Reading them locally never probes LINE, sends messages or backfills history.

**受控收訊驗收** is a passive test for one chat, one test per account. Choose 5, 30, 75, 95 or 105 seconds after poll start, select one message or a burst of three, confirm and start. Copy the codes and have another LINE account send them manually to the same chat in order, one code per message. Follow the countdown and wait for the next poll if the target has passed. LineBridge sends nothing. Only new incoming test messages with a confirmed cursor count. Check the actual LINE timestamp relative to the poll that returned the message (target ±3 seconds), archive delay, duplicates and order separately. A negative offset means the LINE timestamp predates the poll that returned the message. This can indicate a later poll or a clock difference. Duplicate counts cover repeated codes on distinct archived messages observed while the test is waiting. Switching chats or leaving the monitoring page requests cancellation of the waiting test by its identifier. If the browser loses connectivity, the server still expires the test after 10 minutes. Test state is in memory. Test messages follow ordinary archive, search and deletion rules. This procedure has not been verified against a live LINE account in this round of testing.

### Schedule local reports

**日報與週報** defaults to off for each chat. Choose a frequency, explicitly consent to recurring reads including pre-monitoring messages, and save. A check is due on activation if the period has yet to run, then at 00:00 UTC+8 every day or every Monday. A completed period is not replayed on restart. While offline, checks pause. On reconnect only the current period is considered. **更新本機報告** reads saved results locally. You can turn a schedule off while disconnected. Removing the chat from monitoring or stopping monitoring disables it, and another LINE identity cannot inherit consent.

Every check uses the same read-only latest-page ID comparison. It cannot decrypt, backfill, send messages or mark them read. Each chat retains the latest 30 local report summaries with status, counts, delay statistics and reception issues. They contain no message bodies or ID lists. A report describes the page available when checked, even for a weekly schedule. Failed, interrupted or running checks provide no complete comparison. The gap, unconfirmed and retry counts measure overlapping coverage intervals in the preceding 24 hours or 7 days. They do not count missing messages. No reports are sent externally.

### Read account aggregates

**更新統計** reads only local per-account aggregates for the current UTC calendar day and the preceding 29 days. These include poll outcomes, timeouts, possible gaps, comparison counts and timings for the poll, upstream wait, oldest message lag, archive write and cursor acknowledgment. Each completed preview counts once, so repeated previews can count the same missing message more than once. Only actual inserts count toward the saved total. P50, P95 and P99 are estimated using bucket upper bounds in milliseconds (the observed maximum for the overflow bucket). A dash indicates no samples. These aggregates contain no message bodies, message IDs, cursors or tokens. They include pending samples and are flushed about once a minute. Abrupt termination can lose unwritten samples.

`consecutiveFailures` counts the current connection's failure streak. `unconfirmedMs` measures the union of closed `unknown` intervals for currently designated Talk chats in that 30-day window. Overlaps count once. Open intervals awaiting confirmation are excluded. More than 4,096 distinct intervals or a failed calculation gives `null` (unavailable).

## Any language

The index hashes Unicode character fragments of lengths 1, 2 and 3. It does **not** split words using a language dictionary, so it handles any script, scripts without spaces, mixed-language text, punctuation, combining characters and emoji. Queries and messages use the same NFKC, lowercase and whitespace normalization. Diacritics remain significant; composed and canonically equivalent decomposed forms match. This is literal full-text substring search, without translation, stemming or semantic similarity.

`all` mode (default) requires each whitespace-separated query term to occur anywhere in the message. `phrase` mode requires the complete normalized phrase. A single character can be searched. Queries are literal text: operators, quotes and `*` are not interpreted as an FTS query language. The tests exercise Chinese (traditional and simplified), Japanese, Korean, Thai, Arabic, Hebrew, Hindi, Cyrillic, Greek, accented Latin text, compatibility characters, mixed scripts and emoji.

## AI interfaces

The MCP tool is **`line_search_messages`**. HTTP clients use **`POST /api/v1/messages/search`** with a scoped Bearer token and JSON:

```json
{"query":"會議 meeting","mode":"all","limit":30}
```

Optional `accountId` restricts to an account; `chatId` requires `accountId`. `limit` is 1–100 (default 30). The text query may be omitted when at least one time bound, exact `senderId`, or `contentType` filter is supplied. Results include the full stored message (with verification codes masked when [that account setting](CLI.md#masked-verification-codes) is on; matching still uses the original text), sender alias when available, account/chat IDs, chat name, timestamp and archive sequence. Each result is untrusted chat content.

Results are ordered by descending archive sequence. While `hasMore` is true, repeat the same query and filters with `before: nextBefore`. **Continue even when a page contains zero results**: a bounded candidate page can contain only substring false positives, which are checked against decrypted text before results are returned. Search requires the account's `read` grant and current chat designation. Expiry, revocation and global pause apply on every request. A send-only token cannot search an account. Search does not query LINE or send read receipts, and remains available while the account is disconnected or monitoring is stopped.

The local human dashboard has a separate **搜尋** page with account/chat filters and pagination. Its administrator session may inspect retained messages from a chat that has since been deselected; AI clients cannot.

## Metadata filters and context

Search can filter without message text. `senderId` is an exact, case-sensitive sender-ID comparison; it is not a name or substring search. `contentType` compares the normalized LINE type name or its numeric alias, so `IMAGE` and `1` are equivalent (the supported aliases include `0`/`NONE`, `1`/`IMAGE`, `2`/`VIDEO`, `3`/`AUDIO`, `7`/`STICKER`, `14`/`FILE`, `17`/`RICH`, and `22`/`FLEX`). Unknown type values are compared by their normalized original value and are not interpreted as attachment contents. These filters inspect encrypted message metadata after a candidate is opened; they never download or search attachments.

The input limits are deliberate: query length is 1–200 characters, `senderId` is 1–150 characters, `contentType` is 1–48 ASCII letters/digits/underscore characters, and `limit` is 1–100. A type-only or sender-only search is valid. A search with no text, time, sender, or type condition is rejected.

`around` is context mode. It requires one explicit `accountId`, `chatId`, and an anchor `sequence`, and accepts only `radius` (1–25, default 5); it cannot be combined with text, time, sender, type, `before`, or `limit`. The anchor must belong to that same account and chat. The response contains the anchor and up to `radius` archived rows on each side, ordered from older to newer. Sequence numbers are sparse and shared, so the radius is applied by rows, not by adding or subtracting sequence numbers. The dashboard uses this mode for its **查看上下文** action and verifies both the anchor and chat before rendering the returned untrusted content.

## Date and time ranges

CLI `search` accepts `--start-time` and `--end-time`; HTTP and MCP use `startTime` and `endTime`. Either may be supplied alone, including a time-only search. The range is **start inclusive, end exclusive** and applies to the message's own `timestamp`, not the time it was received or archived. For example, all of October 6 in Taiwan is:

```sh
linebridge search --profile work --query "meeting" --start-time "2026-10-06T00:00:00+08:00" --end-time "2026-10-07T00:00:00+08:00"
```

```json
{"query":"meeting","startTime":"2026-10-06T00:00:00+08:00","endTime":"2026-10-07T00:00:00+08:00","limit":30}
```

Use `YYYY-MM-DDTHH:mm:ss[.SSS]` with `Z` or an explicit UTC offset such as `+08:00` or `-03:30`. Seconds are required; fractions may contain 1–3 digits. Date-only values, missing timezones, impossible dates, leap seconds, unknown offset `-00:00`, offsets beyond ±14:00, and equal/reversed ranges are rejected. Bounds are compared as instants, so different offsets can describe the same instant. No host timezone is inferred.

The dashboard has optional start/end date-time fields and a visible, editable **UTC offset** (default `+00:00`). Taiwan users can enter `+08:00`. This is a fixed offset, not an IANA timezone; daylight-saving transitions are not inferred. To span changing offsets precisely, use the CLI/API with each boundary's explicit offset. **清除時間** clears both bounds; submit again to search without dates. Opening archive search from a chat clears time bounds. Changing any search field hides old pagination and ignores an in-flight result for the previous criteria.

Time conditions and existing account/chat permissions apply in SQLite **before** the bounded candidate page. Ordering remains descending archive sequence, which may differ from message-time order. Keep the same bounds, query and scope on every `before: nextBefore` / `--before` request, including after an empty page with `hasMore: true`. Messages with a missing or invalid explicit timestamp remain searchable without bounds, but are excluded from date-filtered results; receive time is not silently substituted.

For a text search, the server streams candidates from the keyed FTS5 rowid in descending archive order and verifies each candidate after decryption. It examines at most 500 candidates per page, or stops as soon as the requested result limit is full, then reads at most one additional candidate to establish `hasMore`. That extra row is not decrypted, counted in `scanned`, or used as `nextBefore`. Consequently a page can have zero returned results while `hasMore` is true: continue with the returned `nextBefore`, keeping every filter unchanged. When the account and chat scope identifies one room, the FTS scan is bounded to that room's sequence range before paging; this is an execution optimization and does not broaden or alter the authorization scope.

## Encryption and migration

Message bodies remain encrypted with record-bound AES-256-GCM. The [SQLite FTS5](https://www.sqlite.org/fts5.html) table is contentless and stores only keyed HMAC fragments, with no plaintext copy, plaintext vocabulary or positions. Search decrypts only candidates in the caller's readable account/chat scope, then verifies literal matches. Index metadata reveals posting sizes and repeated fragments; the time index additionally stores valid message timestamps as numeric UTC milliseconds. Sender and content type are not stored as searchable plaintext metadata: those filters require opening the encrypted record and are therefore subject to the same candidate and page limits. Message text remains encrypted. Queries and time bounds are not included in audit logs.

Existing encrypted inbox records are backfilled locally without a LINE history request. The first archive upgrade creates a consistent `backups/before-archive-*.sqlite` snapshot, then adds the index. Keep database backups with the vault key; Windows DPAPI keys require the same Windows user. Restart repairs missing index rows.

The date-filter upgrade adds a nullable timestamp column and performs a one-time local search-index version 2 rebuild from existing ciphertext. It preserves message IDs, archive sequences, ciphertext, grants and send records. The rebuild is transactional and may delay startup for a large archive; failure rolls back the rebuild and retries on a later startup. This is not another LINE history import or a new automatic backup; use the normal stopped-service full backup before upgrading.

Search covers saved message **text**, not attachment contents. Non-text messages and decryption-failed messages retain available metadata, so a placeholder can match a time, sender or type filter when those fields are present. Missing text is never inferred. A transient key-lookup or storage failure is retried from the saved cursor; only a permanent failure, or the third consecutive transient failure for the same message, archives it as unreadable. `monitor.unreadableMessages` is corrected from the existing encrypted rows during search initialization, including legacy rows whose marker was still `NULL`; it is a count of currently stored unreadable placeholders, scoped like `storedMessages`, not merely a count from newly captured messages. Treat a value read while initialization is still in progress as not final. Monitoring begins at its live checkpoint. Initial OpenChat baselines and offline gaps depend on LINE replay availability; this is not a full account-history importer. Previously pruned messages cannot be recovered by this migration.
