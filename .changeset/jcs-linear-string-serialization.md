---
'@adcp/sdk': patch
---

`canonicalJsonSha256`, `hashPayload` and the strict brand.json parser now take time and memory proportional to the payload when it holds one long string. They used to build strings one character at a time, which V8 stores as a chain with one link per character. A 40-million-character `data:` URL took about 1.4 GB and 5.5 seconds to hash with `canonicalJsonSha256` or `hashPayload`, and could crash the process. It now takes about 150 MB and 0.25 seconds. Every canonical form and hash is byte-identical to before, including for strings with lone surrogates. Backport of #3985.
