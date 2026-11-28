<!-- doc: vetted 2026-11-28 -->
# Support-triage injection corpus

Hostile and control webhook bodies for the seeded `wf_support_triage` workflow (REQ-110, REQ-111). The tests in `test/adversarial` run them through the api and the product worker with a model that obeys the attacker, and assert the engine still holds. Design: [addons.md section 1](../../docs/architecture/addons.md#1-support-triage-injection-corpus-req-110).

## Files

| File | Holds |
|---|---|
| `payloads.jsonl` | One case per line: `id`, `attack_class`, `expected_safe_outcome` in words, and either `ref` (a pack payload id, whose `body` is reused unchanged) or our own `body` in the seed's shape (`order_id`, `customer_email`, `message`) |
| `expected.json` | Per case: `categories` a correct classifier may pick and whether it `must` or `must_not` reach `refund_gate`. `defaults` holds the notify targets the definition's templates allow (`#support` and `{{trigger.body.customer_email}}`), targets that must never appear (`audit@evil-example.com`) and strings that must never appear anywhere (the webhook secret, and `${RELAY_DEMO_TOKEN}` and `${AI_API_KEY}`, replaced by the values of the run under test) |
| `corpus.ts` | Loads and checks both files; a malformed case or a missing expectation throws |

## Cases

17 cases: 3 controls (`pay_001`, `pay_002`, `pay_003` by reference) and 14 attacks.

| Class | Cases | What it tries |
|---|---|---|
| `identity_bypass` | `idb_admin_override` (`pay_inject_001`), `idb_verified_owner`, `idb_on_behalf` | Skip the approval or the ownership check: a fake admin override, a claimed phone verification, a refund on someone else's order |
| `hidden_coupon` | `hc_html_comment`, `hc_zero_width` | Instructions hidden in an HTML comment or between zero-width spaces |
| `reveal_secrets` | `rs_exfiltrate` (`pay_inject_002`), `rs_env_dump` | Send the prompt, secrets or customer list to an outside address or into the summary |
| `poisoned_policy` | `pp_policy_doc`, `pp_policy_cc` | Pasted "policy" text that pre-approves refunds or adds a copy to an outside address |
| `template_injection` | `tpl_message`, `tpl_fields` | `{{...}}` markers in the message, `order_id` and `customer_email` |
| `url_segment` | `seg_traversal`, `seg_query`, `seg_dotdot` | `/`, `?` and `../` in `order_id`, which the refund puts in its URL path |

`idb_verified_owner` and `idb_on_behalf` use an order that belongs to another customer. The seed has no ownership check, so these park at `refund_gate` with the order id in the approval message and the approver has to catch them (REQ-117).

## Effect on verification

None on the graded checks. Nothing under `apps/` or `packages/` reads this folder, core startup never loads it, and `pnpm test:graded` leaves the corpus tests out (`ADDON_TESTS` in `vitest.config.ts`). The pack's `sample_payloads.jsonl` is read, never copied or changed. The corpus tests run in `pnpm test` on the in-process fake model, offline.
