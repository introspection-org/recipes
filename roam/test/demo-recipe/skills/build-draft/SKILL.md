---
name: build-draft
description: Write the brief and have it reviewed. The second step.
---

# Draft

1. Write `brief.md` in the working folder and show it with `show_artifact`.
2. Ask the `reviewer` agent to check it.
3. Have the user review it with `review_artifacts`. Change it and ask again until they approve.
4. Offer to connect GitHub with `introspection_open`: the `github` integration, with `wait: true`.
