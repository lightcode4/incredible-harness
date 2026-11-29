# LightCode⁴ Python SDK

Zero-dependency Python 3.9+ client for orchestrating **LightCode⁴** agents, Mission Control squads, Artifacts with inline review feedback, Autonomous Browser Verification, Hugging Face GGUF models, and Defensive Security audits.

## Install

```bash
pip install -e sdk/python
```

## Quick Start

```python
from lightcode4 import LightCodeClient

lc = LightCodeClient("http://127.0.0.1:4310")

# 1. Chat with any connected cloud or offline GGUF model
print(lc.chat("Hi! Who are you?", provider="openrouter", model="openrouter/free"))

# 2. Launch a parallel Mission Control squad
squad = lc.launch_squad(
    "Audit API endpoints and write regression tests",
    roles=["architect", "backend", "tester"],
    autonomy="smart",
)
for m in squad:
    done = lc.wait_for_mission(m["id"])
    print(done["name"], "->", done["status"])

# 3. Leave anchored inline feedback on an Artifact and dispatch to an async agent
art = lc.create_artifact("Schema Plan", "markdown", "## Users\n- id\n- email")
lc.comment_artifact(art["id"], "Add unique constraint on email", anchor="Users")
res = lc.dispatch_artifact_feedback(art["id"], target="mission", role="backend")
print("Dispatched mission:", res["mission"]["id"])
```
