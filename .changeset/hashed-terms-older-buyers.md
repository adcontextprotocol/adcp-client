---
'@adcp/sdk': patch
---

fix: never send altered terms under their original digest to an older buyer

When a seller on AdCP 3.3 or later answered a buyer on 3.2, the SDK removed the fields 3.2 doesn't define, also inside terms and rights that carry a digest. The digest no longer matched, and nobody told the buyer that, say, an exclusion was gone. Now each part a digest covers arrives exactly as it was hashed, or is left out and named.

**What a 3.2 buyer receives**

- **Sent as hashed, with the fields 3.2 doesn't define:** `channels` and `excluded_channels` on rights, and `collection_lists`, `collection_lists_exclude`, `geo_value_labels` and a `gender` beside an age in accepted terms. The 3.2 schemas accept them and the digest verifies.
- **Left out of a list, and named in `errors`:** in `get_media_buys`, an accepted proposal that 3.2 can't carry, such as one with a daypart `start_time`, metro `value_labels`, an `operator_fee` or a print metric. The buy stays, without `accepted_proposal`, `accepted_proposal_id` and `accepted_proposal_terms_digest`. The entry has code `VERSION_UNSUPPORTED` and `details` with `media_buy_id`, `proposal_id` and `readable_in: "3.3"`. `get_creative_delivery` and `list_creatives` do the same for a manifest or a rights grant. `list_content_standards` says it in `message`, because 3.2 allows no `errors` there.
- **Left out of a call that changed something, and named in `message`:** a format snapshot in `create_media_buy` and `update_media_buy`. The call still reports success with its ids.
- **Refused with `VERSION_UNSUPPORTED`:** `get_content_standards`, when the standards hold an acceptance profile 3.2 can't carry.

Buyers on 3.0 and 3.1 have none of these digests, so nothing is withheld from them. They now receive `channels` and `excluded_channels` on rights too.

**Requests to an older seller.** `preview_creative`, `validate_input` and the other calls that change nothing now send the channels a rights grant is limited to; they used to drop them. `check_governance` sends a proposal as it was hashed, and is refused before it is sent when the agent's release can't carry it.

**What sellers see.** `onVersionTranslation` and the log report what was withheld as `version_hashed_terms_withheld`, and fields sent although the buyer's release doesn't define them as `version_undeclared_fields_sent`. Neither is listed as removed.
