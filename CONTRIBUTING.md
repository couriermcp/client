# Contributing to @couriermcp/client

Thank you for helping improve CourierMCP!

## Development Setup

- Requires **Node.js >= 22.0.0** (zero npm dependencies).
- For half-page A4 label rendering tests: **Python 3** with `Pillow` and `pypdf` installed (`python3 -m pip install --user Pillow pypdf`).

```bash
# Run the full test suite (including repo hygiene & zero-credential canary tests)
npm test
```

## Non-Negotiable Guidelines

1. **Zero Credential Custody**: Never add any code path that transmits carrier passwords, OTPs, session cookies, or auth tokens to the Worker or logs them to disk/stdout.
2. **Zero Runtime Dependencies**: Keep `package.json` `dependencies` empty (`{}`) so merchants can audit the entire client easily.
3. **No Carrier-Specific Secrets or Proprietary Internals**: The open-source client stays generic and clean; `tests/repo-hygiene.test.mjs` enforces hygiene invariants automatically.
4. **Tests Required**: All changes must pass `npm test` (including `tests/repo-hygiene.test.mjs` and `tests/zero-credential-leak.test.mjs`).

## Submitting a Pull Request

1. Fork `couriermcp/client` and create a feature branch.
2. Make focused changes and add/update tests under `tests/`.
3. Run `npm test` and confirm all tests pass.
4. Open a Pull Request describing the change and how you tested it.
