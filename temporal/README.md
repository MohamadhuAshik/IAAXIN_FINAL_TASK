# Temporal wiring (not executed in this package's tests)

`activities.js`, `workflows.js` and `worker.js` wire the tested functions of `src/` into Temporal:

- `gstNightly` – the nightly books check (`src/jobs/nightly.js`), scheduled at 01:30 IST by `ensureNightlySchedule`;
- `gstCompleteQueued` – sleeps for the portal's suggested time and finishes a queued 2A / 2B / IMS download;
- `gstPollUpload` – polls GSTR-1 / IMS upload status until the portal has processed it.

They need `@temporalio/worker`, `@temporalio/workflow`, `@temporalio/client` (not installed here) and a
Temporal server; neither was available, so these three files have not been run. Install the
packages in your service, call `startGstWorker({ address, deps })` and `ensureNightlySchedule(...)`.
