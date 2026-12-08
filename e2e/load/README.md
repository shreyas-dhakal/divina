# Compose API load test

From a checkout, run:

```sh
e2e/load/run.sh
```

Requires a running Docker daemon, Docker Compose 2.24.4 or newer (for `!override`), OpenSSL and access to pull base images. The runner builds the checkout's server image and starts the deployment bundle's Postgres, migrate and server services in a fresh Compose project. It generates throwaway credentials and removes the project's containers, networks and Postgres volume on exit. The built image and Docker build cache can be reused.

k6 1.0.0 runs in a container on the private application network. The overlay restricts the server to private networks and keeps its API internal. The workload uses 12 synthetic promises, a synthetic approval route with a reserved `.invalid` hostname and synthetic pull request references. Model extraction is disabled.

## Workload and thresholds

All four scenarios run concurrently for 30 seconds at four requests per second each. This is a bounded regression profile for one project with the stock API rate limits. Seeding and export happen before timing starts.

| Scenario | Request | Success condition | p95 budget |
| --- | --- | --- | ---: |
| Sync | `POST /sync/import` | `200`, all 12 promises match the exported Markdown baseline | <500 ms |
| Promise read | `GET /promises` | `200`, the synthetic catalogue is present | <250 ms |
| Webhook enqueue | `POST /v1/orgs/load-test/approvals` | `202`, a pending approval is returned | <500 ms |
| Report | `POST /findings` | `201`, a finding is created for the submitted PR reference | <500 ms |

Project-relative paths use `/v1/orgs/load-test/projects/demo`. Each scenario must complete at least 120 requests with zero HTTP failures, zero failed response checks and no dropped iterations. k6 can schedule an extra request at the duration boundary. After k6 exits successfully, the runner counts persisted findings, approvals and webhook jobs and verifies that each approval has a requested job. Webhook latency covers the approval transaction and enqueue. The runner reaches the API directly inside Compose. This profile leaves proxy/TLS overhead, live webhook delivery, hook retry throughput and larger or multi-tenant deployments unmeasured.

## Local baseline

On 2026-12-06, the harness ran the server from `a3c0017` on an Apple M4 with 10 CPU cores, 16 GiB RAM and macOS 27.2.1. The arm64 Colima VM had 4 vCPUs and 5.77 GiB RAM visible to Docker Engine 29.5.2. It ran Ubuntu 24.04.4 LTS, Docker Compose 5.5.1, PostgreSQL 16.16 and k6 1.0.0. Other local verification jobs were active during the run.

| Scenario | Timed requests | p95 |
| --- | ---: | ---: |
| Sync | 121 | 148.88 ms |
| Promise read | 121 | 92.99 ms |
| Webhook enqueue | 120 | 177.34 ms |
| Report | 121 | 163.34 ms |

All thresholds passed. k6 reported 483 timed requests and 15.55 completed iterations per second across its 31.1-second run, with zero HTTP failures, failed response checks or dropped iterations. PostgreSQL contained 120 approvals, 120 requested webhook jobs and 121 findings. The runner removed the test project's resources after verification.
