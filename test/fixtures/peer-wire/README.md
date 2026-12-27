# What 3.x peers received from a published release

`cases.json.gz` records what AdCP 3.0, 3.1, 3.2 and 3.3 peers received from the
release named in `baseline.json`. `test/lib/peer-wire.test.js` runs the same
cases through this checkout and fails on any difference it does not list by
name.

There are four kinds of case:

| Kind                 | Tools                                         | What runs                                                                |
| -------------------- | --------------------------------------------- | ------------------------------------------------------------------------ |
| `answer`             | every tool in the 3.3 bundle                  | a handler's answer through the conversion alone                          |
| `answer end to end`  | every tool a server takes a plain handler for | the same answer through `createAdcpServer`                               |
| `request`            | every tool in the 3.3 bundle                  | an application's request through the conversion alone                    |
| `request end to end` | every tool a client can call                  | the same request through `AgentClient`, and storyboard `sample_request`s |

Payloads hold every field the schema declares, digest-covered ones included, so
a field that one release defines and another doesn't is always present. Most
are not valid. Each result is stored as changes to the input: `[path, value]`,
or `[path]` for something removed.

## When the test fails

A 3.x peer now receives something else. Fix the code. If the difference is
intended, add it to `INTENDED` in the test, with the reason.

See what was recorded for one tool and release:

```bash
node scripts/generate-peer-wire-fixtures.mjs --print get_media_buys 3.2
```

## Regenerating

Only to move the baseline to a newer published release, or after adding cases
to `test/helpers/peer-wire.js`. The script downloads the release from npm and
runs it, so the result never depends on this checkout's source:

```bash
node scripts/generate-peer-wire-fixtures.mjs                    # same release
node scripts/generate-peer-wire-fixtures.mjs --version 18.0.0   # a newer one
```

It is deterministic: two runs write the same file.
