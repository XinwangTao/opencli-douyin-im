# opencli-douyin-im 0.8.0

Read-only Douyin (抖音) IM adapters for [opencli](https://www.npmjs.com/package/@jackwener/opencli): turn the Douyin **web** client into scriptable CLI output (table / JSON) for DMs, group announcements, group members, and video comments — plus a daily digest, a local comment archive, and a performance baseline.

No npm package is modified. Everything is a user overlay at `~/.opencli/clis/douyin/`; delete 7 files and the stock CLI is back.

## Highlights

- **Read-only by default.** 5 of the 6 commands are `access:read` — they only open and scroll. `group-send` is the single write command, and it is dry-run unless you pass `--confirm`.
- **Comments are ~7x faster.** Dropping a per-command page navigation took a single video read from 8–19s down to **1.1–1.9s** (the navigation alone cost 6.7–7.2s).
- **Incremental reads that scale.** `comments --stop-at-cid` stops at a known comment and returns only what is newer; a full digest over 19 videos (including zero-comment patrol) runs in **43s**.
- **Honest degradation.** Commands report `truncated` / `has_more` / `scanned` instead of silently returning a short list, and "read failed" is never reported as "no comments".
- **Offline after the fact.** `archive.mjs` stores comments as JSONL (deduped by `cid` across files) and queries them without touching the browser.

## What's inside

Commands — 5 read-only + 1 write:

| Command | What it reads |
|---|---|
| `opencli douyin inbox [--limit N] [--unread]` | conversation list: name, last message, time, unread, group vs. direct |
| `opencli douyin messages <name\|index> [--limit N]` | recent messages in one conversation |
| `opencli douyin group-announcements <name\|index> [--limit N]` | group announcements |
| `opencli douyin group-members <name\|index> [--limit N]` | group members with `user_id`, `total`, `truncated` |
| `opencli douyin comments <video-id\|url> [--limit N] [--all] [--stop-at-cid <cid>] [--with-replies]` | video comments, paged |
| `opencli douyin group-send <name\|index> "<text>" [--confirm]` | **write** — one plain-text message; dry-run unless `--confirm` |

Tools — plain Node ESM, no third-party dependencies:

- `tools/digest.mjs` — daily digest: unread / announcements / new comments / health.
- `tools/archive.mjs` — comment archive: `sync`, `query`, `stats`, plus `--export csv|md`.
- `tools/bench.mjs` — performance baseline: `run`, `show`, `diff`.

## Notable engineering details

- **Messages are `column-reverse`.** The newest row is the *first* DOM child, and older history lives at *negative* `scrollTop`. Writing a positive offset gets clamped to 1px and silently does nothing; paging is `scrollTop = before - clientHeight`.
- **Comment requests are signed by the page, not by us.** The page's mssdk installs the signature hook. A fetch that runs before the hook is ready returns **HTTP 200 with an empty body** — that has to be treated as an error, not as "zero comments".
- **The comment editor is Draft.js.** `execCommand('insertText')` writes *twice* (once into the model, once natively) and leaves a bare text node behind, after which Draft stops re-rendering. The only working path is CDP `Input.insertText`.
- **The comment read used to navigate per command.** `page.goto('/video/<id>')` cost **6,774 / 7,151ms** — about 70% of an early-stop read — while the comment API only needs the tab on a loaded `douyin.com` document. Removing that navigation is the 8–19s → 1.1–1.9s win.
- **The send button is an `<svg>`.** It has no `.click()`. Availability can only be read as `display:none` ↔ `display:block`; *neither* state sets `disabled`.
- **Group member ids come from React fibers.** The fiber hangs off the row element itself; `participant` lives at `.return.return` — **depth 2** — and is read defensively (via 0–2, depth 0–7) rather than hard-coded.

## Install / quick start

```powershell
pwsh scripts\install.ps1                          # copy 7 adapter files into ~/.opencli/clis/douyin/
pwsh scripts\verify.ps1 -Group "<your group>"     # 8-step acceptance run (group-send is dry-run only)
opencli douyin inbox --unread                     # first real read
```

`verify.ps1` runs 6 browser commands + `adapter check` + one `group-send` **dry-run** (no `--confirm`, so it never types and never sends). Exit 0 = every step PASS or SKIP.

## Requirements

- **opencli 2.0.3+** with a passing `opencli adapter check douyin`.
- **Chrome already logged in to `www.douyin.com`** — the login session is reused; no credentials are stored.
- **Node 18+** for the `tools/*.mjs` scripts.
- **PowerShell 7** (`pwsh`) for the `scripts/*.ps1` scripts.

## Known limitations

- **Cold start is slow.** With no warm tab the first run pays a `/chat` navigation of **7–40s** and will miss any 20s budget; later runs take 3–8s.
- **No concurrency.** All commands share one warm tab, so two at once steal the tab from each other. Run them serially.
- **DOM-dependent, so it breaks on redesign.** Selectors are hash-suffixed class fragments; a platform change is a work-item, not a bug report.
- **Sub-replies are incomplete.** Only the 1–3 inline previews are available; the dedicated sub-reply endpoint returns an empty body.
- **Comment replies are not enabled.** `comment-reply` ships under `wip/` and is not installed.

## Disclaimer

Personal, read-only export and research use. This project depends on the Douyin web DOM and private endpoints, so it breaks whenever the platform changes. Frequent calls can trip rate limiting, captchas, or temporary blocks — control your own frequency. Users are responsible for complying with the platform's terms of service and local law.
