# Dependency updates

Checked on 2026-10-23. Patch-only changes are omitted from this overview.

## Major updates

- **express: 4.18.2 → 5.3.0**
  - Replaced the old wildcard route with an optional named wildcard and normalized
    its array value to a string. Root and nested backup paths remain supported.
  - Replaced the removed `express.static.mime` customization with static response
    headers so authenticated `.log` files still use `text/plain; charset=utf-8`.
  - Handled an undefined request body to preserve the existing response to empty
    or unparsed restore requests.
  - Reviewed the [Express 5 migration guide](https://expressjs.com/en/guide/migrating-5/).
- **node: 24.x**
  - Added the Node 24 requirement to `package.json` and `.nvmrc`, and documented
    installation in `README.md`.
  - Verified using Node.js 24.22.0 and npm 11.19.1.

## Minor updates

- argon2: 0.30.3 → 0.45.1

## Dependency cleanup and reproducibility

- Removed the redundant `path` and `readline` npm packages; the application uses
  Node's built-in `node:path` and `node:readline` modules.
- Added `package-lock.json` to version control and removed its ignore rule so
  `npm ci` reproduces the verified dependency tree.

## Security and verification

- Initial `npm audit`: 12 vulnerable packages (2 critical, 6 high, 1 moderate,
  3 low). Final `npm audit`: **0 vulnerabilities** across all dependencies.
- Ran `npm update`, then a clean `npm ci` successfully.
- Final `npm outdated`: no outdated direct dependencies.
- `npm ls --depth=0`: all declared dependencies installed without tree errors.
- `npm test`: **10 checks passed** using Node's built-in test runner. Coverage
  includes existing password hashes and new hash round trips; public UI assets
  and status; API/log authentication; root, nested, encoded, and cached tree
  routes; plain-text logs; rejected async middleware; restore request validation;
  JSON and form restores; pattern generation and log streaming; compressed and
  uncompressed listings; and full/incremental tree creation, updates, and removal.
- Server tests use an isolated configuration and a stub Borg executable. No live
  Borg repository or real restore was exercised.
- The historical `test.sh` requires local backup fixtures that are unavailable;
  `test_data.js` references a missing `./data` module. The new `npm test` suite
  supplies its own fixtures and does not depend on either legacy script.
