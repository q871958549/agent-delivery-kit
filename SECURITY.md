# Security Policy

- Never pass tokens via command-line arguments in shared environments; always prefer `GITEA_TOKEN_FILE` or restricted file permissions (`0600`).
- Pre-ack tickets validate `HMAC-SHA256` payloads in constant time and reject path traversal or SHA mismatches fail-closed.
- Report suspected vulnerabilities privately to the repository maintainer before public disclosure.
