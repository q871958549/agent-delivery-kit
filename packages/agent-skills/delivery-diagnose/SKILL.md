---
name: delivery-diagnose
description: Diagnose a failed build, configuration drift or mismatch between agents with reproducible evidence. 故障排查、配置漂移、验证工具降级。
---
<!-- managed by agent-delivery-kit -->

1. Identify the symptom, failing action and expected result. Search project decisions and check the current revision before trusting history.
2. Start with read-only checks. Compare source, installation, runtime discovery and observed behavior separately. Limit logs to relevant lines.
3. If a service is down, try an equivalent local check once and report what it proves. Do not substitute simulated success for a missing gate.
4. For analysis-only requests stop after explaining likely cause, evidence and recommendation. For authorized fixes add a regression case, run affected gates and record the finding with scope and date.
