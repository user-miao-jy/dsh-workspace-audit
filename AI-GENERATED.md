# AI-generated disclosure

**This project is AI-generated software, reviewed by its human owner.**

## What generated it

| field | value |
|---|---|
| assistant | DeepSeek Harness (DSH) |
| model | `deepseek-flash` |
| generated on | 2026-12-14 |
| scope | all source code, locale files, README, SVG icon and the commit that introduces them |
| human role | brief, requirements, test runs, review, edits, and final sign-off |

The plugin was produced from a human brief in a DSH session: audit a workspace
against its own session logs and report files no conversation has used. The
assistant wrote `index.js`, `lib/audit.js`, the locale files, the icon and the
documentation; the human ran it against a real 5k-file workspace and reviewed
the output before publishing.

## How to read this project's AI involvement

- **Code**: generated, then exercised against a real workspace (35 unused root
  files and 8 unreferenced directories were found and independently confirmed
  by the earlier ad-hoc scripts).
- **Tests**: there is no automated test suite yet. The `node --check` CI job
  only proves the files parse. Treat the audit result as advisory.
- **Review**: the human owner reviewed the code paths that read files and
  confirmed the plugin is read-only: it never writes, moves or deletes anything.

## Suggested commit trailer

If you continue this repository with AI assistance, make it visible:

```text
AI-Generated: yes
Generated-By: DeepSeek Harness (deepseek-flash) on 2026-12-14
Reviewed-By: <your name>
```

GitHub does not render an official "AI-generated" badge for repositories
(as of 2026-12). The repository therefore declares it in four places:

1. this file,
2. the banner and disclosure section in `README.md`,
3. the `ai-generated` repository topic,
4. the git commit trailer above.

Community badge projects such as `ai-level.dev`, Quillx or
`vibe-coded-badge-action` can add a rendered badge on top if desired.

## License

MIT. Reuse and modification are allowed under the LICENSE in this repository;
keep this disclosure with substantial copies so downstream users know the
provenance.
