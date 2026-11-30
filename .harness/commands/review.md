---
description: Audit staged & uncommitted git changes by severity (critical to low)
---
Perform a rigorous code review of the current git diff (`@git` / `@diff`).
Rank every finding by severity (**Critical**, **High**, **Medium**, **Low**) with exact `file:line` references, root-cause explanation, and concrete fix suggestions.
Check for bugs, race conditions, missing error handling, security vulnerabilities, and test gaps.

Extra review focus: $ARGUMENTS
