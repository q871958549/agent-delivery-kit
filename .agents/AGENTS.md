# Agent Delivery Kit — Repository Guide

- **Zero-dependency design**: Root CLI (`bin/agent-delivery.mjs`), stdio MCP server (`mcp/agent-delivery-mcp.mjs`), hooks (`packages/antigravity-kit/hooks/`), and refinery controllers use only Node.js/Python standard libraries.
- **Line endings & hygiene**: Keep all committed text files strictly LF (no CRLF). Put temporary scripts or logs outside the repository root.
- **Security & privacy**: Run `npm run check:sanitize` before pushing; never commit private paths, workstation identifiers, or real secret values.
- **Validation**: Verify affected packages locally (`npm run test:cli`, `npm run test:mcp`, `npm run test:antigravity-kit`, `npm run test:governor`, `npm run test:refinery`, `npm run test:clients`).
- **PR flow**: Never force-push or push directly to `main`; open Ready PRs and let CI + `refinery.yml` squash-merge green changes.
