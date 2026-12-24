# Recipes (alpha)

Runs a Recipe in [Pi Roam](https://github.com/earendil-works/pi/tree/main/apps/roam), Pi's browser app: its
instructions, skills, tools and subagents, with its questions, file reviews and phases in Roam's own page. It is part of
`@introspection-ai/recipes` and does nothing until you install it in Roam. It is an alpha: anything may change, and
[some of a Recipe does not run yet](#not-covered-yet). How it works is in
[the design document](https://github.com/introspection-org/recipes/blob/main/docs/design/pi-roam.md).

## Install

You need Node 26.15.1 or later (`node -v`):

```bash
npm install -g @earendil-works/pi-roam@latest
```

If npm warns about a `0.0.1` placeholder, or the shell says `command not found: pi-roam`, that terminal has an older
Node. Switch to Node 26, for example with `nvm install 26 && nvm use 26`, and install again.

```bash
pi-roam
```

```bash
pi-roam plugin install npm:@introspection-ai/recipes
```

Open the link that `pi-roam` prints and sign in to a model provider. Then:

1. Make a project: **•••** beside **New** in the sidebar, then **New project…**.
2. Add a Recipe to it: **•••** on the project's row, **New…**, then **Recipe**, near the end of the list. Enter the
   Recipe's full path and choose **Save**. Install that Recipe's own dependencies first. For a Recipe with several agents,
   add the agent's name: `/path/to/introspection-operator#build`. If the path itself has a `#` and you want no agent, end
   it with one.
   The Recipe's page then shows Roam's owner its skills, starting prompts, tools and subagents, a warning when its checks on tool calls do not run here, or why it does not load.
3. Start a session in the project: select the project, choose a model and send a message.
   The Recipe's prompts marked `suggest` are offered under the message box, to Roam's owner; one picked goes into the box.

The Introspection CLI does all of this in one step for the Recipe or the folder you are in: `introspection local --roam`,
or `introspection operator --roam` for the Operator. It writes the project it wants to `introspection.recipes.json` in
Roam's config folder (`pi-roam paths`), and the plugin makes it, once:

```json
{
  "projects": {
    "any key": {
      "folder": "/path/to/work-in",
      "recipe": "/path/to/recipe#agent",
      "name": "My agent",
      "asked": "1"
    }
  }
}
```

`pi-roam config check --json` answers with the project's page, or why it could not be made. A project you delete stays
deleted until `asked` changes. Taking an entry out of the file removes nothing.

**In the Mac app** (Apple silicon, macOS 26.2 or later): start `pi-roam` as above, then open the app. It uses the Pi
that is already running, with its plugins. The CLI's `--roam` takes it to the project. There is no Linux app.

After changing a Recipe's tools, run `pi-roam restart`. To remove the plugin:

```bash
pi-roam plugin remove npm:@introspection-ai/recipes
```

**Only use a Recipe you trust.** Its tools run inside Roam's own process on your computer.

**If bold text shows as `**text**`**, npm installed `marked-cjk-friendly` 0.1.4, which breaks bold and italics
everywhere in Roam 1.11.0. Put back the version Roam was built with, then restart Roam:

```bash
(cd "$(mktemp -d)" && npm pack marked-cjk-friendly@0.1.3 && tar -xzf marked-cjk-friendly-0.1.3.tgz --strip-components=1 -C "$(npm root -g)/@earendil-works/pi-roam/node_modules/marked-cjk-friendly") && pi-roam restart
```

## Introspection pages

`introspection_open` shows a card with a button that opens the page. With `wait`, the card closes and the agent goes on
when you choose **Return to agent** on the page, or **Done** on the card. The link comes from the Introspection CLI, so
the computer running Roam needs it installed and signed in (`introspection login`). **Return to agent** works only in a
browser on that computer; elsewhere, use **Done**.

## MCP servers

The plugin adds each MCP server the Recipe declares to Roam, beside the Recipe, with the address from its manifest or
its `.pi/mcp.local.json`. Roam connects to it. If a server needs a sign-in, open it in Roam's Settings and sign in; the
agent can also ask you to. Each agent can call only the tools it lists, through Roam's code mode. Servers you add in Roam
yourself are not limited this way.

- A server that needs headers or its own OAuth client is not added, as Roam takes neither. Nor is one with `behind`.
- There is no `mcp` command. The agent is told so, in case the Recipe's skills use it.
- The agent sees the names of a server's other tools, and is refused if it calls one.
- After changing the Recipe's servers, save its folder again or run `pi-roam restart`.

## Not covered yet

- Steps started by mentioning a skill with `@`.
- Extensions that use anything but `registerTool`. The agent is told which of its tools are missing.
- Guards and notes an extension adds through hooks. **The Operator's block on destructive git commands does not run
  here.**
- `documents` and `today`.
- Hiding a subagent's tools from the main agent. It sees a tool that only a subagent lists, and is refused if it calls it.
- In `show_artifact`, a past version or a diff. In `review_artifacts`, what changed since the last review.
- The Recipe's model settings. Roam's own model choice applies.

## Work on the plugin

To run a checkout of this repository in Roam, first install and start `pi-roam` as above. Then, from the checkout, with
Node 26:

```bash
git clean -Xdf src && pnpm install && pnpm build:ts
```

```bash
pi-roam plugin install "$PWD"
```

`git clean` removes only generated files, which the build writes again. One left over from another branch stops the build
with an error such as `Cannot find module './arguments.js'`.

`src/roam/plugin/test/demo-recipe` is a small Recipe that uses each card once. Add it to a project as above, start
a session and ask for a one-page brief. Its last card needs the Introspection CLI
signed in: `introspection login`.

To run the tests:

```bash
pnpm test:roam
```

After a change, run `pnpm build:ts` if it was in `src/`, then `pi-roam apply`.

The page tests are skipped unless `PI_ROAM_BROWSER_TESTS=1` is set. Every test uses a scripted model.
