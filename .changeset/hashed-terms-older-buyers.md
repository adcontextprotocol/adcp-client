---
'@adcp/sdk': patch
---

fix: never send altered terms under their original digest to an older buyer

When a seller on AdCP 3.3 or later answered a buyer on 3.2, the SDK removed the fields 3.2 doesn't define, also inside terms and rights that carry a digest. The digest no longer matched, and nobody told the buyer that, say, an exclusion was gone. Now each part a digest covers arrives exactly as it was hashed, or is left out and named. What was agreed always arrives.

**What a 3.2 buyer receives**

- **Sent as hashed, with the fields 3.2 doesn't define:** `channels` and `excluded_channels` on rights, and `collection_lists`, `collection_lists_exclude`, `geo_value_labels` and a `gender` beside an age in accepted terms. The 3.2 schemas accept them and the digest verifies.
- **Left out of a list, and named in `errors`:** in `get_media_buys`, an accepted proposal that 3.2 can't carry, such as one with a daypart `start_time`, metro `value_labels`, an `operator_fee` or a print metric. The buy stays, without `accepted_proposal`, `accepted_proposal_id` and `accepted_proposal_terms_digest`. The entry has code `VERSION_UNSUPPORTED` and `details` with `media_buy_id`, `proposal_id` and `readable_in: "3.3"`. `get_creative_delivery` and `list_creatives` do the same for a manifest or a rights grant. `list_content_standards` says it in `message`, because 3.2 allows no `errors` there, and so do `check_governance` and `get_plan_audit_logs` for a runtime attestation: the decision and the rest of the log still arrive.
- **Left out of a call that changed something, and named in `message`:** a format snapshot in `create_media_buy` and `update_media_buy`. The call still reports success with its ids. The message names up to six places and counts the rest.
- **Commitments are always sent as hashed:** `accept_proposal`, `buy_products`, a finalized `refine_proposals` result, `acquire_rights`, `update_rights` and `build_creative` still succeed with their ids, and the digest verifies, also when 3.2 can't carry the terms. The server's own strict response check looks past exactly those objects and still checks the rest of the answer. Any other buyer that validates strictly at 3.2 sees a validation error on those terms, with the ids still in the data.
- **Draft proposals are left out one by one:** `request_proposals` and `refine_proposals` send the drafts 3.2 can carry and name each other one in `errors`, with `proposal_id` and `readable_in: "3.3"`. In `refine_proposals`, a source that lost some of its drafts becomes `partial` and a source that lost all of them `unable`, with a `reason` that says the seller did revise it.
- **No draft 3.2 can carry:** the call fails with `VERSION_UNSUPPORTED`, and `details` has `proposal_ids` and `readable_in`. The answer is stored, so a retry with the same key gets it again and never makes a second set of drafts. The message says at which release to retry, with a new `idempotency_key`. Errors the seller reported itself stay in `errors`.
- **Tasks that finish later:** a completed task with only such drafts reads as `failed` in its webhook, in `get_task_status` with or without `include_result`, and in `list_tasks`. A task that failed or was rejected keeps its own status and reason; the drafts are left out of its result.
- **Which release to ask for:** `readable_in` and the message name the lowest release that carries the terms and that this seller serves, and `supported_versions` lists all of them. Such an error has `recovery: "correctable"`. When the seller serves none, the error says so, names no release and is `terminal`. A webhook can be sent by a worker that doesn't know what the seller serves, so there the message says "if this seller serves it".
- **Refused with `VERSION_UNSUPPORTED`:** `get_content_standards`, when the standards hold an acceptance profile 3.2 can't carry.

**What a buyer on this SDK sees.** A finalized `refine_proposals` result used to throw `ProposalResponseVerificationError` on a 3.2 client when 3.2 had no form for something in its terms. The client now returns it when the digest verifies and nothing else is wrong, and adds a `version_newer_terms_received` entry to `result.debug_logs` with the release that defines the terms. `verifyRefineProposalsResponse` names them in `newerTerms`. Drafts are checked as strictly as before. Versions already published, up to 17.6.0 and 18.0.0-beta.8, still throw: the seller did finalize the proposal, so their users should negotiate AdCP 3.3 or upgrade.

Buyers on 3.0 and 3.1 have none of these digests, so nothing is withheld from them. They now receive `channels` and `excluded_channels` on rights too.

**Requests to an older seller.** `preview_creative`, `validate_input` and the other calls that change nothing now send the channels a rights grant is limited to; they used to drop them. `check_governance` sends a proposal as it was hashed, and is refused before it is sent when the agent's release can't carry it.

**What sellers see.** `onVersionTranslation` and the log report what was withheld as `version_hashed_terms_withheld`, fields sent although the buyer's release doesn't define them as `version_undeclared_fields_sent`, and committed terms the buyer's release doesn't accept as `version_hashed_terms_sent_unaccepted`. None of them is listed as removed.
