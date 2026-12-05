# Architecture Decision Records (ADR)

## ADR-001: Use **t=5s** over the title card
- **Status:** accepted
- **Date:** 2026-12-02
- **Source Session:** `thread_pu1rp9` (turn 12)
- **Alternatives Considered:** the title card

Poster choice —** I compared candidate frames and picked **t=5s** over the title card.

## ADR-002: Use `localhost` as a hostname over `127
- **Status:** accepted
- **Date:** 2026-12-04
- **Source Session:** `thread_pu1rp9` (turn 40)
- **Alternatives Considered:** `127

Let me use `localhost` as a hostname instead of `127.0.0.1`:

## ADR-003: keep evidence gating in `generateConfirmedPayloads` (used by the lab), b
- **Status:** accepted
- **Date:** 2026-12-04
- **Source Session:** `thread_6ekoce` (turn 24)

keep evidence gating in `generateConfirmedPayloads` (used by the lab), but make the legacy `generateExploitPayloads` default to full kit (backwards compatible with tests): default `requirePrimitive` to false and `includeSpray` to...
