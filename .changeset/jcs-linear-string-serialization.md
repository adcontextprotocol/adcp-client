---
'@adcp/sdk': patch
---

`canonicalJsonSha256`, `hashPayload` and signed-body verification now take time and memory proportional to the payload when it holds one long string. They used to build strings one character at a time, which V8 stores as a chain with one link per character. A 40-million-character `data:` URL took about 1.3 GB to hash with `canonicalJsonSha256` and 2.7 GB with `hashPayload`, and could crash the process. It now takes about 120 MB. Every canonical form and hash is byte-identical to before, including for strings with lone surrogates.
