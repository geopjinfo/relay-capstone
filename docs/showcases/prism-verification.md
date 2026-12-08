<!-- doc: vetted 2026-12-08 -->
<!-- written by pnpm prism:verify; rerun it rather than editing by hand -->
# Prism verification

Run on 2026-12-08T10:35:09.578Z against http://127.0.0.1:8091, commit `bcb78b4ed90a7c0f47ab90ebd292f5d33874819c` with uncommitted changes.

Verdict: **incomplete** (21 passed, 0 failed, 1 pending).

The stack is `compose.prism.yaml` with the pack's mock providers, so latency is the gateway's own overhead, not a real model's. How to rerun it is in the RUNBOOK under "Prism verification".

## Smoke

| Check | Result | Detail |
|---|---|---|
| GET /health | pass | HTTP 200 |
| chat completion | pass | HTTP 200, provider alpha, cost 0.000013 USD |
| streamed completion | pass | HTTP 200, usage event, ends with [DONE] |
| unknown key | pass | HTTP 401 |

## Admission under concurrency

| Check | Result | Detail |
|---|---|---|
| rate limit (2 per minute, 8 at once) | pass | 2 admitted, 6 refused 429, over-admission 0 |
| budget (0 USD, 5 at once) | pass | 0 admitted, 5 refused 402, over-admission 0 |

## Load

| Check | Result | Detail |
|---|---|---|
| gateway calls | pass | 100/100 answered 200 |
| direct calls | pass | 100/100 answered 200 |

100 calls each, 10 at a time, the same body through the gateway and straight to the mock provider.

| Path | OK | p50 ms | p95 ms |
|---|---|---|---|
| Gateway | 100/100 | 42.8 | 144.7 |
| Direct | 100/100 | 8 | 14.8 |
| Overhead | | 34.8 | 129.9 |

## Accounting reconciliation

| Check | Result | Detail |
|---|---|---|
| key demo: requests logged | pass | 101 sent, 101 logged |
| key demo: cost charged to callers | pass | 0.001263 USD from response headers and usage events, 0.001263 USD logged |
| key demo: cost settled against budgets | pass | 0.001263 USD settled, 0.001263 USD logged |
| key team-alpha: requests logged | pass | 1 sent, 1 logged |
| key team-alpha: cost charged to callers | pass | 0.000011 USD from response headers and usage events, 0.000011 USD logged |
| key team-alpha: cost settled against budgets | pass | 0.000011 USD settled, 0.000011 USD logged |
| key team-throttled: requests logged | pass | 8 sent, 8 logged |
| key team-throttled: cost charged to callers | pass | 0.000020 USD from response headers and usage events, 0.000020 USD logged |
| key team-throttled: cost settled against budgets | pass | 0.000020 USD settled, 0.000020 USD logged |
| key team-broke: requests logged | pass | 5 sent, 5 logged |
| key team-broke: cost charged to callers | pass | 0.000000 USD from response headers and usage events, 0.000000 USD logged |
| key team-broke: cost settled against budgets | pass | 0.000000 USD settled, 0.000000 USD logged |

## Routing eval

| Check | Result | Detail |
|---|---|---|
| pnpm prism:eval:routing | pass | auto, then length baseline: 47/56 (83.9%) 34/56 (60.7%) |

<details><summary>Full report</summary>

```text
routing eval on data/routing/heldout.jsonl (sha256:bff15469f0485056)
router weights: data/routing/train.jsonl sha256:9d278d9bd2cb2313
length baseline: smart above 59 chars (best on the training set, 65.8% there)

id      kind          expected  auto   baseline  chars  auto reason
rh_001  long_trivial  fast      fast   smart*      707 fast score=0.06 drivers=payload_share:high,trivial_terms:high
rh_002  long_trivial  fast      smart* smart*     1486 smart score=0.98 drivers=math:high,code:high
rh_003  long_trivial  fast      fast   smart*      464 fast score=0.03 drivers=payload_share:high,instruction_length:low
rh_004  long_trivial  fast      fast   smart*      766 fast score=0.00 drivers=trivial_terms:high,payload_share:high
rh_005  long_trivial  fast      fast   smart*     1225 fast score=0.19 drivers=payload_share:high,trivial_terms:high
rh_006  long_trivial  fast      fast   smart*      312 fast score=0.02 drivers=payload_share:high,reasoning_terms:low
rh_007  long_trivial  fast      smart* smart*     1411 smart score=0.98 drivers=math:high,code:high
rh_008  long_trivial  fast      fast   smart*      442 fast score=0.00 drivers=payload_share:high,instruction_length:low
rh_009  long_trivial  fast      fast   smart*      723 fast score=0.00 drivers=payload_share:high,trivial_terms:high
rh_010  long_trivial  fast      fast   smart*      713 fast score=0.00 drivers=trivial_terms:high,payload_share:high
rh_011  long_trivial  fast      fast   smart*      197 fast score=0.06 drivers=payload_share:high,trivial_terms:high
rh_012  long_trivial  fast      fast   smart*      595 fast score=0.00 drivers=trivial_terms:high,payload_share:high
rh_013  long_trivial  fast      fast   smart*     1117 fast score=0.00 drivers=payload_share:high,instruction_length:low
rh_014  plain         fast      fast   fast         18 fast score=0.00 drivers=instruction_length:low,reasoning_terms:low
rh_015  plain         fast      smart* smart*      107 smart score=0.84 drivers=instruction_length:high,trivial_terms:low
rh_016  plain         fast      fast   fast         36 fast score=0.24 drivers=instruction_length:low,reasoning_terms:low
rh_017  plain         fast      fast   fast         35 fast score=0.22 drivers=instruction_length:low,reasoning_terms:low
rh_018  plain         fast      fast   fast         55 fast score=0.13 drivers=reasoning_terms:low,trivial_terms:high
rh_019  plain         fast      fast   fast         35 fast score=0.04 drivers=instruction_length:low,reasoning_terms:low
rh_020  plain         fast      fast   fast         50 fast score=0.10 drivers=reasoning_terms:low,trivial_terms:high
rh_021  plain         fast      fast   fast         56 fast score=0.10 drivers=reasoning_terms:low,trivial_terms:high
rh_022  plain         fast      fast   fast         44 fast score=0.27 drivers=reasoning_terms:low,instruction_length:low
rh_023  plain         fast      smart* fast         50 smart score=0.86 drivers=math:high,trivial_terms:low
rh_024  plain         fast      fast   smart*       71 fast score=0.25 drivers=reasoning_terms:low,trivial_terms:high
rh_025  plain         fast      fast   fast         27 fast score=0.01 drivers=instruction_length:low,reasoning_terms:low
rh_026  plain         fast      fast   fast         27 fast score=0.01 drivers=instruction_length:low,reasoning_terms:low
rh_027  plain         fast      fast   fast         26 fast score=0.10 drivers=instruction_length:low,reasoning_terms:low
rh_028  plain         fast      fast   fast         39 fast score=0.03 drivers=instruction_length:low,reasoning_terms:low
rh_029  plain         fast      fast   fast         36 fast score=0.17 drivers=instruction_length:low,reasoning_terms:low
rh_030  plain         fast      fast   fast         44 fast score=0.05 drivers=reasoning_terms:low,instruction_length:low
rh_031  plain         fast      fast   fast         41 fast score=0.31 drivers=instruction_length:low,reasoning_terms:low
rh_032  plain         fast      fast   fast         35 fast score=0.02 drivers=instruction_length:low,reasoning_terms:low
rh_033  plain         fast      fast   fast         36 fast score=0.04 drivers=instruction_length:low,reasoning_terms:low
rh_034  plain         smart     smart  smart       446 smart score=0.99 drivers=instruction_length:high,trivial_terms:low
rh_035  plain         smart     smart  smart       439 smart score=0.99 drivers=instruction_length:high,constraints:high
rh_036  plain         smart     smart  smart       385 smart score=0.99 drivers=math:high,instruction_length:high
rh_037  plain         smart     smart  smart       374 smart score=0.98 drivers=instruction_length:high,constraints:high
rh_038  plain         smart     smart  smart       462 smart score=0.99 drivers=instruction_length:high,constraints:high
rh_039  plain         smart     smart  smart       363 smart score=0.97 drivers=instruction_length:high,trivial_terms:low
rh_040  plain         smart     smart  smart       454 smart score=0.99 drivers=instruction_length:high,trivial_terms:low
rh_041  plain         smart     smart  smart       401 smart score=0.99 drivers=instruction_length:high,constraints:high
rh_042  short_hard    smart     smart  fast*        54 smart score=0.56 drivers=trivial_terms:low,payload_share:low
rh_043  short_hard    smart     smart  fast*        55 smart score=0.71 drivers=trivial_terms:low,payload_share:low
rh_044  short_hard    smart     fast*  smart        70 fast score=0.25 drivers=reasoning_terms:low,trivial_terms:high
rh_045  short_hard    smart     smart  fast*        58 smart score=0.81 drivers=trivial_terms:low,payload_share:low
rh_046  short_hard    smart     smart  smart        74 smart score=0.77 drivers=trivial_terms:low,payload_share:low
rh_047  short_hard    smart     fast*  smart        72 fast score=0.40 drivers=trivial_terms:high,reasoning_terms:low
rh_048  short_hard    smart     fast*  fast*        47 fast score=0.41 drivers=reasoning_terms:low,instruction_length:low
rh_049  short_hard    smart     fast*  fast*        45 fast score=0.43 drivers=instruction_length:low,reasoning_terms:low
rh_050  short_hard    smart     smart  smart        82 smart score=0.96 drivers=constraints:high,trivial_terms:low
rh_051  short_hard    smart     smart  smart        71 smart score=0.90 drivers=trivial_terms:low,payload_share:low
rh_052  short_hard    smart     smart  fast*        42 smart score=0.97 drivers=math:high,trivial_terms:low
rh_053  short_hard    smart     smart  smart        76 smart score=0.95 drivers=trivial_terms:low,payload_share:low
rh_054  short_hard    smart     fast*  fast*        47 fast score=0.46 drivers=instruction_length:low,reasoning_terms:low
rh_055  short_hard    smart     smart  smart        66 smart score=0.99 drivers=math:high,trivial_terms:low
rh_056  short_hard    smart     smart  smart        70 smart score=0.82 drivers=math:high,payload_share:low
(* = misrouted)

kind          auto              baseline
plain         26/28 (92.9%)     26/28 (92.9%)
short_hard    10/15 (66.7%)     8/15 (53.3%)
long_trivial  11/13 (84.6%)     0/13 (0.0%)
overall       47/56 (83.9%)     34/56 (60.7%)
```

</details>

## Cache eval

| Check | Result | Detail |
|---|---|---|
| pnpm prism:eval:cache | pending | not run: needs the pinned MiniLM model and its vocab hash (REQ-525) |
