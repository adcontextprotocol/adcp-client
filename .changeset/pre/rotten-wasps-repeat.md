---
'@adcp/sdk': patch
---

fix(mcp): read task status and `task_id` from text-only AdCP responses

An MCP seller that returns the AdCP task envelope as **text content only**, with no `structuredContent`, was reported as `completed` no matter what the envelope said. `extractResponseData` parsed the same text and returned `status: 'submitted'`, so a buyer got `status: 'completed'` and `data.status: 'submitted'` from one response. For `create_media_buy` that meant an async create was treated as finished: no task was recorded to poll and no `media_buy_id` was kept.

`ProtocolResponseParser.getStatus` now derives the task status from the same parsed text envelope the payload comes from, using the existing task-envelope allowlist — the exclusive lifecycle statuses (`submitted`, `working`, `input-required`, `auth-required`) are trusted, and the shared literals (`completed`, `canceled`, `failed`, `rejected`) count as task status only when the envelope carries no domain fields. A domain payload such as a media buy with `status: 'active'` or `'completed'` still falls through to `completed` and normal data parsing. `getTaskId` reads `task_id` from the same envelope, so a submitted create can actually be polled instead of falling back to the runner-side correlation id.

`structuredContent`, `isError`, A2A, `get_task_status` and the raw `data` wrapper paths are unchanged, and text that is not JSON — or JSON that is not an AdCP envelope — behaves exactly as before.

Sellers should still put task status and `task_id` in `structuredContent`; this only stops the client losing a submitted task when they don't.
