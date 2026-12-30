---
'@adcp/sdk': minor
---

Storyboards that require `fixture_account_resolution_runner` can now use the `property_list_reference` check. The check names no account, so the sandbox account guard allows it only for lists the storyboard created in a confirmed sandbox account, and checks every response it gets. In every storyboard, an issued token that equals one of the run's own credentials now fails the check and is never sent.
