# Live output delivery receipts

Companion to [OpenVibe.Live #1622](https://github.com/OpenVibers/OpenVibe.Live/pull/1622). Live needs to know whether the
specific output of the current mirrored broadcast is sending media to the destination it selected. An enabled
destination, a legacy `output.state` of `live`, or a platform viewer count is not sufficient evidence.

## Internal HTTP contract

`GET /api/v1/sessions/:id/output-deliveries?live_slot_id=<Live managed stream id>` accepts a **direct** Network
`svc:live` bearer for `openvibe.openre` with the existing `openre.session.read` capability, and `X-OV-Subject` set to
the canonical owner subject. The server verifies the bearer, looks up the exact session, matches the subject against
the stored definition owner, and matches the slot against that definition's stored Live `managed_stream` external
reference. The header alone never provides access. If those checks pass, an empty list means there is no current proof,
not that any external platform is offline. The route is not exposed in the public schema and responses are not cached.

The response is `{ session_id, deliveries: [...] }`. Each delivery contains only:

| Field | Meaning |
| --- | --- |
| `output_id`, `destination_id` | The immutable OpenRestream output and configured destination IDs. |
| `destination_generation` | The configuration revision the worker opened, advanced on changes that affect delivery. |
| `output_attempt_id`, `worker_generation` | An opaque ID for the specific FFmpeg run and the restream worker generation. |
| `platform`, `channel_ref` | The platform and optional normalized channel descriptor from that same destination revision. |
| `acknowledged_at` | When the worker observed the latest forward frame or output-time progress (not when the write landed). |

The endpoint exposes no transport URL, ingest key, passphrase, owner subject, worker ID, or provider response.
`channel_ref` is configured metadata, **not** proof that a platform account owns an ingest key. The Live consumer must
bind the response to its current mirrored session and managed slot and match the immutable OpenRestream destination ID
and generation to its trusted assignment; never match a thumbnail by the slug alone. Leave the card without a
fallback picture on missing, stale, mismatched, or failed evidence.

## Lifecycle and rollout

The worker snapshots the output epoch and exact opened destination generation for each FFmpeg process. It registers
and acknowledges delivery only after forward frame or output-time progress, and retries a failed write on later
progress without restarting the encoder (the run's epoch-guarded `live` state too: until it lands the receipt stays
hidden). A new process starts without proof, even when it reuses the same output row.
Delivery edits/re-keys, stop/restart, assignment changes, ended or expiring ingest, and stale workers or progress make
old receipts unreadable. A draining worker returns an output it no longer runs (say, after closing the encoder on a
missed Stop→Start) to `pending` under its assignment and epoch, so the newest generation picks it up. It starts no
new output after drain begins. Retirement keeps ownership and retries cleanup at a bounded cadence until the prior
consumer is confirmed closed or its session is known absent. Unconfirmed cleanup does not hand the output over. Database
generation fences also cover writes by older control-plane binaries. Legacy workers produce no proof; existing
destination, output, and viewer-count responses do not change.

Merge/deploy OpenRestream (API, migration, and restream workers) before rebasing and enabling the held Live #1622
change. The expected safe mixed-version state is no receipt until the new worker has shown real progress.
