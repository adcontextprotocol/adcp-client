---
'@adcp/sdk': patch
---

The compliance rollup no longer caps a bundle when a storyboard ANDs a product predicate with a `compliance_testing.*` predicate and only the product predicate failed. For example, `media_buy.buying_modes contains wholesale` together with `compliance_testing.scenarios`: a seller that does not offer wholesale declined the product, so the scenario grades `not_applicable`. The bundle stays capped when a `compliance_testing.*` predicate failed, alone or together with a product predicate, so an agent still cannot drop a scenario string to escape a scenario.

The runner records which root predicates failed in `skip.unmet_capability_paths` on the `capability_unsupported` row. This optional field lists every alternative's path for an unsatisfied `any_of`, and `account.sandbox` for the sandbox gate. Rows without the field, including routed runs, keep the old grading.
