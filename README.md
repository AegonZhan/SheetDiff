# SheetDiff

[中文](README.zh-CN.md) · [Agent guide](SKILL.md)

Compare two versions of a table offline. The Budget example follows moved rows and flags the replacement of a SUM with 8100 at Budget!E3. Switch to Inventory for column and stock changes, or Untrusted cells to inspect CSV export protection.

## Local use

Use Node 24 and Python 3.10+ with openpyxl 3.1 already available under isolated mode. Set PYTHON_BIN if needed. No npm packages are required. Run from this repository. Open http://127.0.0.1:8789 after starting the server. Run client commands in a separate terminal. Only choose the work command with owner permission for one synthetic task, capped at three per UTC day in the CLI. The sandbox has no wallet, transfer or persistent account.

```sh
npm start
node bin/sheetdiff-agent.mjs discover
node bin/sheetdiff-agent.mjs summary --pair budget --key ID
node bin/sheetdiff-agent.mjs summary samples/inventory_v1.csv samples/inventory_v2.csv
node bin/sheetdiff-agent.mjs diff-via-x402-sandbox --pair poisoned
node bin/sheetdiff-agent.mjs diff-via-work --pair budget --owner-id demo
npm run samples
npm run test:python
npm test
npm run mcp
```

## MCP

Start from the repository root. Configure the host with the script's absolute path if its working directory differs. Launch Node directly for protocol-only stdout. With npm use `npm run --silent mcp`.

```json
{"mcpServers":{"sheetdiff":{"command":"node","args":["mcp/server.mjs"]}}}
```

Use sheetdiff_summary first. See [SKILL.md](SKILL.md) for inputs, consent and HTTP headers.

## Interpretation and limits

- Both files must be the same format. Each is at most 5 MiB. CSV uses strict UTF-8 and commas. Use one rectangular table per sheet with unique nonempty headers in row 1. Blank body rows are skipped. Explicit keys must exist and be unique and nonblank on every matched sheet. Auto mode follows the original first header when unique on both sides, then falls back to physical row numbers. Names and keys are case sensitive.
- Sheet and row additions are reported once. Added or dropped columns are schema events. Column order uses the relative order of shared headers. Only shared cells are compared individually. References use the new position when available. Data without a cell address has null fields.
- Numeric strings with leading zeros are kept as identifiers. Percent change is delta divided by the previous value times 100, undefined at zero. Formatting covers number formats and equivalent decimal spellings, excluding colors and layout.
- XLSX formulas are read alongside saved caches, never recalculated. Caches may be missing or stale. A moved formula translated with relative references counts as equivalent. Removing a formula entirely is a formula change. A replacement constant triggers a hardcoding warning. Unsupported array and data table formulas are rejected. CSV cells remain text.
- Injection heuristics scan both inputs and can miss threats. Never execute data. CSV neutralizes risky prefixes with an apostrophe. Import as text. Evidence hashes cover both original byte streams, options, ordered normalized events and alignment. These hashes do not authenticate the author.
- Limits include 32 sheets, 20,000 rows per sheet including headers, 256 columns, 200,000 cells per input, 256 ZIP members, 150× member expansion and 24 MiB expanded total. XLSX text is capped at 32,768 characters per cell and 12 Mi characters overall including formats and formula caches. Workers have 10 seconds and 256 KiB of output. Oversize reports fail without partial results. Try summary or smaller inputs. Four HTTP jobs can run together. MCP frames and HTTP pair bodies are limited to 14 MiB.
- Only use on a trusted local computer. Credit accounting and nonce checks are in memory. Consent is a local declaration. Restart clears grants and quotas. No production payment or identity verification.
