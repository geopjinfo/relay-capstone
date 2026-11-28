<!-- doc: vetted 2026-11-28 -->
# Refund with approval

`workflow.json` is the smallest workflow where a sensitive step really reaches the order system: an `approval` gate, then `order_action` refunding `trigger.body.order_id`, then an email to the customer with the refund's `reference_id`. It isn't a seed and core startup never loads it.

`test/e2e/refund-approval.e2e.test.ts` creates and publishes it through the api, runs it on the product worker against the pack's mock world, and checks both outcomes:

- **Approve:** nothing reaches the world while the run is parked. After the decision the refund lands once with `Idempotency-Key: {run_id}:{step_seq}`, the order is `refunded`, and `duplication_check.py` exits 0 (REQ-009, REQ-016, REQ-017).
- **Reject:** the run ends `cancelled` after the gate, the order keeps its status and the world's ledger stays empty.

To try it by hand on the compose stack (orders `ord_2001` to `ord_2003` are seeded in the mock world):

```bash
curl -s -X POST localhost:8080/workflows -H "Authorization: Bearer $RELAY_DEMO_TOKEN" \
  -H 'content-type: application/json' -d @examples/refund-approval/workflow.json
curl -s -X POST localhost:8080/workflows/wf_refund_approval/publish -H "Authorization: Bearer $RELAY_DEMO_TOKEN"
curl -s -X POST localhost:8080/workflows/wf_refund_approval/trigger -H "Authorization: Bearer $RELAY_DEMO_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"input":{"order_id":"ord_2002","customer_email":"arjun@example.com","reason":"Arrived cracked"}}'
```

Then approve or reject it from the console's Approvals page, or with `POST /approvals/{id}/approve`.
