# CSP conformance corpus (copied)

The `cases/` suites and `fixtures/` files are copied unchanged from the Craft
Sharing Protocol specification repository,
<https://github.com/craftsharingprotocol/craftsharingprotocol>, directory
`specification/conformance/`, at commit
`2954bbfbefb071050fd2cc52130a6b055a7e7df5` (CSP 0.19.0). They are licensed
under the Apache License 2.0 (`LICENSE` in this folder) and are used only by
`test/csp-conformance.test.js`.

The fixture bytes are hashed by the cases: never reformat them
(`.prettierignore`, and `fixtures/.gitattributes` disables text conversion).
Only the suites for operations this client implements are copied (not the
JSON Schema suites or the writable-backend cases). Refresh them together with
the client when it moves to a new CSP version.
