# Nurse photo upload

Run commands from `nurse_upload` with Node.js 22 or newer. The app is independent of the registration project. Its layout follows the Welcare registration header and document upload control.

## Local preview

The default mode ignores Azure settings. The preview needs no packages. Install project dependencies before running the full test suite.

```sh
node server.js
```

Open [the local page](http://127.0.0.1:3000). Enter a synthetic ID such as `00Test-009`. Select or drop one synthetic JPEG, PNG or WebP image up to 10 MiB. Check the ID and preview before submitting. Preview mode returns an unavailable message and retains both for retry. Remove clears both. Stop with Ctrl+C. Restart older processes to load the new multipart handler.

## Selecting a photo

Tap **Choose photo** to open the standard image file picker directly. You can also drop a file directly on the photo area. Cancelling leaves the previous preview in place. Review the preview and patient ID, then tap **Submit**. The loopback preview is accessible only on the machine running it.

Select a JPEG, PNG or WebP image. Export unsupported formats such as HEIC to a supported format before selecting them. Renaming a file does not convert it. A preview only confirms local decoding. The server checks the actual file signature, declared type and image structure. A truncated image or mismatched type can fail these checks. An older server expecting a raw image will also reject the current multipart request. Restart the local preview from the current source if the old generic format error persists. Use only synthetic files for checks.

## Patient ID association

Both the browser and server require 1–32 ASCII letters or digits with optional single hyphens between groups, counting the hyphens toward the limit. Case and leading zeros are preserved. Confirm this provisional rule with the hospital. The app cannot verify that an ID exists or matches the patient.

**Submit** sends one `patientId` and one `photo` in a multipart POST body at `/api/photos`. The original filename is replaced by `photo`. The ID stays out of browser request URLs, headers, application responses and app logs. The Azure blob path contains the exact ID in plaintext. Anyone with access to blob names or Azure request logs may see it. Restrict access to those records and review SDK tracing before patient use. The browser clears the ID and preview on success, removal or page exit. The server receives the plaintext ID and original image in memory. Disable body capture, sensitive telemetry and session replay in any surrounding infrastructure. See [OWASP logging guidance](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html).

The validated patient ID prefix is the only patient association for new uploads. The app sends no custom blob metadata or tags and requires no patient encryption key. Image metadata stripping still runs before the upload. Existing blobs, including any legacy encrypted metadata, are unchanged. Any separate reader that needs to decrypt legacy metadata still requires the original key.

## Cloudflare Workers

Use the repository root as the Workers project root. The Worker entry point is `worker.js`. The configuration in `wrangler.jsonc` routes `/api/*` through the Worker and serves only `public/` as assets. A static-only deployment cannot process uploads. The loopback Node server is a separate local entry point.

Before enabling live uploads:

1. Restrict the site and API to approved staff using [Cloudflare Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/) or an equivalent authenticated gateway. Cover every public hostname and preview URL. The Worker checks the browser origin and request header but cannot authenticate staff by itself. Protect against abuse with appropriate rate limits. Review patient-data processing, access, retention, and logging controls before using patient photos.
2. Confirm approval for the [Cloudflare Images binding](https://developers.cloudflare.com/images/optimization/binding/), including transformation charges. It receives the original image bytes. The Worker checks dimensions, rejects animated PNG/WebP and re-encodes with Images instead of native Sharp. It rejects output with detected EXIF, XMP or textual metadata. The two encoders can produce different files, particularly WebP. Confirm quality and orientation with synthetic samples. No Images library or public photo URL is needed.
3. Set the **runtime secret** `AZURE_STORAGE_CONNECTION_STRING` on the production Worker. A build-only secret is unavailable to requests. The Worker accepts a standard Shared Key connection string for `queryamala` or the explicit HTTPS BlobEndpoint for that account with a scoped SharedAccessSignature. Prefer a scoped, time-limited credential that permits creating blobs. `AZURE_STORAGE_CONTAINER` is set to `nurse-upload` in Wrangler. Keep credentials and request bodies out of logs. Azure paths include patient IDs.
4. For an authorized release use the Workers build command settings with no frontend build step and deploy command `npx wrangler deploy` from the repository root. Do not override the configuration with a static-only assets command. Check the production Worker is named `nurse-upload`, with the `IMAGES` binding and runtime secret present. No browser-side Azure keys or Azure CORS changes are needed.
5. From an authorized browser, GET `/api/photos` should return JSON with HTTP 405. A 404 or an HTML site page indicates the Worker route is missing. For an approved end-to-end check submit a synthetic image with a unique synthetic ID and verify the matching private blob. Expect HTTP 201 with `{"saved":true}` only after [Azure Put Blob](https://learn.microsoft.com/en-us/rest/api/storageservices/put-blob) returns 201 and an ETag. HTTP 503 indicates missing bindings or configuration, 422 indicates image processing failed, and 502 indicates an unconfirmed storage write. Check for the blob before retrying.

### Runtime configuration errors

For HTTP 503, check the production Worker under Settings → Variables and Secrets and Bindings. Do not share secret values.

| Code | Check |
|---|---|
| U01 | The Images binding must be named `IMAGES`. |
| U02 | The container variable must be `nurse-upload`. |
| U03 | The runtime secret `AZURE_STORAGE_CONNECTION_STRING` is absent or empty. Build variables and GitHub secrets are separate. |
| U04 | Check the connection string format and target. Supply only the connection string value, without an environment variable assignment. |

## Local Azure Blob Storage setup

These are future setup steps requiring approval. The app never reads the reference project's environment files.

1. The project pins `@azure/storage-blob@12.34.0` and `sharp@0.34.5` in package.json and package-lock.json. For an approved fresh install, use `npm ci --ignore-scripts --no-audit --no-fund`. Run the offline checks below and confirm the decoder test passes without skips.
2. Confirm an existing private container approved for this use, an HTTPS blob endpoint, and existing permission to create block blobs under the required patient ID prefixes in `nurse-upload`. The app does not create containers, configure access, list blobs or require browser access to Azure. See [Azure storage recommendations](https://learn.microsoft.com/en-us/azure/storage/blobs/security-recommendations).
3. After authorization, an administrator must inject two server-only variables through approved secret management. `AZURE_STORAGE_CONNECTION_STRING` must target the standard HTTPS blob endpoint for `queryamala`. `AZURE_STORAGE_CONTAINER` must be `nurse-upload`. Never put secrets into chat, source files, browser code, logs or command arguments. No .env file is loaded automatically.
4. With port 3000 free, start a new process using `node server.js --azure`. Use the exact loopback address above. Invalid local settings or missing dependencies stop Azure mode. Startup does not verify permissions or persistence. Only after separate authorization, confirm a synthetic write and the corresponding private blob in the intended account. No live check runs in the test suite.

The server limits concurrent uploads to two, checks the origin, size, MIME type and file signature, and uses [sharp](https://sharp.pixelplumbing.com/api-output/) to decode, orient and re-encode photos before storage. It limits inputs to 25 million pixels, rejects reported multi-frame images, and caps input and output at 10 MiB each. Source metadata is discarded. JPEG is recompressed at quality 95. This workflow does not preserve an exact original and cannot remove identifying information visible in the pixels.

Each new save writes `<validated-patient-ID>/<uuid>.<extension>` directly inside `nurse-upload`. For example, `00Test-009` and `00test-009` are distinct prefixes. The prefix is virtual and needs no folder creation. The server generates a fresh UUID per upload and uses `ifNoneMatch: "*"` to prevent overwrites. Existing blobs are not migrated. Only an SDK response with an ETag returns HTTP 201 and `{"saved":true}`. The app then clears the photo and patient ID and shows the **Uploaded** screen. **Start New** returns to a blank upload form. Retrying after a lost response can create a duplicate.

This app binds to loopback. Origin checks do not authenticate staff. There is no staff authorization, patient registry check, audit trail or automatic preview expiry. Keep it local and use synthetic images. Before patient use, require an approved authenticated workflow with patient-specific authorization, protected transport, appropriate workstation and logging safeguards, and approved retention and deletion procedures. Confirm re-encoding is acceptable for the intended records. See [OWASP file upload guidance](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html).

## Offline checks

```sh
node --check public/app.js
node --test
```

Tests use synthetic bytes, loopback HTTP, an in-memory storage mock and a simulated browser DOM. They do not load Azure credentials or contact Azure. They cover static file access, invalid and oversized uploads, origin checks, configuration, decoder failures, patient grouping, UUID filenames, create-only writes, omission of custom blob metadata and tags, missing receipts, provider failure, preview, retry and cleanup. The local orientation and metadata test skips when sharp is absent. Tests do not verify browser rendering or live persistence.
