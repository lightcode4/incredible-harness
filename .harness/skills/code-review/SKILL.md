---
name: code-review
description: Structured code review checklist focusing on correctness, security, and test coverage.
---

When performing a code review:
1. Inspect modified files with `read_file` or `grep` — never guess contents.
2. Check for path-traversal safety, unhandled async errors, and resource cleanup.
3. Verify edge cases have unit tests in `tests/run.ts`.
4. Return a concise bullet list grouped into **Blockers**, **Suggestions**, and **Verified**.
