# Recipes in Pi Roam: a trial

A throwaway plugin that runs a Recipe in [Pi Roam](https://github.com/earendil-works/pi/tree/main/apps/roam). It is
not published, supported or reviewed for safety. What it taught us is in
[the design document](../../docs/design/pi-roam.md#what-the-trial-showed).

## Try it

You need Node 26.15.1 or later. With an older Node, npm installs an empty `0.0.1` placeholder that has no `pi-roam`
command.

```bash
nvm install 26 && npm install -g @earendil-works/pi-roam@1.11.0
```

**If bold text shows as `**text**`**, npm installed `marked-cjk-friendly` 0.1.4, which breaks bold and italics
everywhere in Roam 1.11.0. Put back the version Roam was built with, then restart Roam:

```bash
(cd "$(mktemp -d)" && npm pack marked-cjk-friendly@0.1.3 && tar -xzf marked-cjk-friendly-0.1.3.tgz --strip-components=1 -C "$(npm root -g)/@earendil-works/pi-roam/node_modules/marked-cjk-friendly") && pi-roam restart
```

From the root of this repository:

```bash
(cd experiments/pi-roam/plugin && npm install --ignore-scripts)
```

```bash
pi-roam
```

```bash
pi-roam plugin install "$PWD/experiments/pi-roam/plugin"
```

Open the link that `pi-roam` prints and sign in to a model provider. Then:

1. Make a project.
2. Add a **Recipe** to it, and set its folder to a Recipe's full path, such as this repository's
   `experiments/pi-roam/demo-recipe`. Install that Recipe's own dependencies first. For a
   Recipe with several agents, add the agent's name: `/path/to/introspection-operator#build`.
3. Start a session in the project and ask it to write a brief.

**In the Mac app** (Apple silicon, macOS 26.2 or later): start `pi-roam` as above, then open the app. It uses the Pi
that is already running, with its plugins. We have not tried this. There is no Linux app.

After changing a Recipe's tools, run `pi-roam restart`. To remove the plugin:

```bash
pi-roam plugin remove "$PWD/experiments/pi-roam/plugin"
```

**Only use a Recipe you trust.** Its tools run inside Roam's own process on your computer.

## Not covered

- Steps started by mentioning a skill with `@`.
- Extensions that use anything but `registerTool`, and MCP servers. The agent is told which of its tools are missing.
- Guards and notes an extension adds through hooks. **The Operator's block on destructive git commands does not run
  here.**
- `introspection_open` and `documents`.
- In `show_artifact`, a past version or a diff. In `review_artifacts`, what changed since the last review.
- The Recipe's model settings. Roam's own model choice applies.
- Keeping your other skills out. Roam still lists the ones it finds itself.

## Tests

```bash
cd experiments/pi-roam && npm install && npm test
```

The page test is skipped unless `PI_ROAM_BROWSER_TESTS=1` is set. The model is scripted. A run with a real
one is described in the design document.
