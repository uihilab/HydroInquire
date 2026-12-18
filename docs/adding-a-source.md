# Adding a source

How to add an archive to HydroInquire.

1. Add a family to `SOURCE_FAMILIES` in `lib/source-templates.mjs`. A path with
   no `{YYYY}` or `{HH}` placeholders is treated as a single store, which is
   how ERA5 works — no change to the template machinery is needed.
2. **Probe the live store for its real coverage.** Do not copy a declared time
   axis. Check that a chunk just before your intended start reads back as fill
   and one just after has data.
3. Declare `chunking` honestly. `tiled: false` is what makes the budget gate
   warn about global-field amplification.
4. Give it a `variableMap` if it does not use GRIB short names.
5. Set `rank` only if it ties another family on resolution.
6. Run `node tools/test-templates.mjs`, and the live tier with
   `HYDROINQUIRE_LIVE=1 node tools/test-effort.mjs`.

## Keyed sources

The browser keeps a user's data key in `localStorage` and sends it on API
requests as `x-hydroinquire-data-keys` (URL-encoded JSON). The server parses it in
`lib/data-keys.mjs` and makes it available only to the current request through
`AsyncLocalStorage`. Never log the header, key, provider response body, or an
error that might quote the key. Do not put the key in a query, series cache,
or response.

To add another keyed source, add its field to the data-key parser and settings
panel, validate it through a status-only check endpoint, then add a keyed
variant and adapter. Price the service's actual request path, and keep its
source URL in the series key so it cannot share cached values with another
archive.
