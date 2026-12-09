---
'@adcp/sdk': patch
'@adcp/reporting-storage': patch
---

The manifest inspector now accepts `native_version_ref` on a manifest file entry, as AdCP's `core/reporting-file-entry.json` allows, instead of refusing the whole manifest as `MANIFEST_INVALID`. Each object read passes the entry's decoded, unmodified version to `ReportingResourceReader.read` as `nativeVersionRef`, so a reader for a versioned store (an S3 VersionId, a GCS generation) can read exactly the bytes the manifest listed rather than whatever the key holds now. A value that is not a 1 to 1024 character string is still `MANIFEST_INVALID`.

The GCS resource reader reads a data object at that generation. The HTTPS reader refuses an object read that names a version, because a GET cannot select one.
