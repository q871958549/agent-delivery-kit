# Tier 2B Generic Delivery & Monitoring Templates

Vendor-neutral reference templates distilled from high-frequency production delivery guardrails:

1. **Zero-Downtime Blue-Green Cutover (`blue-green/`)**:
   - `docker-compose.bluegreen.example.yml`: Parameterized dual-slot `app-blue` / `app-green` deployment alongside an immutable Caddy reverse proxy.
   - `Caddyfile.example`: Reads active backend target from `active-slot.caddy` and enforces `health_uri /health/live`.
   - `cutover.sh`: Safe POSIX/bash cutover skeleton (preflight -> warm standby slot -> poll `/health/live` -> atomically swap `active-slot.caddy` -> `caddy reload` -> automatic rollback on verification failure; supports `--dry-run`).
2. **North-Star Prometheus Alert Rules (`monitoring/`)**:
   - `delivery-north-star.rules.yml`: Reference Prometheus alerting rules covering PR Lead Time P90, CI first-pass rate, deploy unavailability, and merge queue backlog with 24h exporter freshness gating.

## Safe Dry-Run Verification

```bash
bash -n templates/blue-green/cutover.sh
bash templates/blue-green/cutover.sh --dry-run
```
