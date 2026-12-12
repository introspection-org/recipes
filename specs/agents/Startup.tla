------------------------------ MODULE Startup ------------------------------
\* A Recipe session starting with one required MCP server that Pi's MCP support connects
\* (`mcp.mode: codemode`, or a server behind a tool). Pi awaits each extension's session_start in
\* turn, in its load order: the Pi CLI loads package extensions, Recipes among them, before its
\* built-in MCP extension; an in-process host may order them either way. The MCP extension connects
\* the servers registered when its own session_start runs, and one registered later right away.
\* The server may connect or fail, and Recipes' wait for it may time out at any moment.
\* Bug "waitInSessionStart" is the code before the fix: Recipes waits for the server inside its own
\* session_start, so under the CLI's order the MCP extension cannot start connecting until that
\* wait has timed out. Bug "noCheck" leaves the server to Pi and checks nothing before the first run.
EXTENDS Naturals

CONSTANTS Bug

VARIABLES order, server, registered, mcpStarted, conn, next, recipes, session
vars == <<order, server, registered, mcpStarted, conn, next, recipes, session>>

Handlers(o) == IF o = "recipesFirst" THEN <<"recipes", "mcp">> ELSE <<"mcp", "recipes">>

Init ==
  /\ order \in {"recipesFirst", "mcpFirst"}
  /\ server \in {"up", "down"}
  /\ registered = FALSE /\ mcpStarted = FALSE /\ conn = "notStarted"
  /\ next = 1 /\ recipes = "idle" /\ session = "starting"

Running(h) == next <= 2 /\ Handlers(order)[next] = h /\ session = "starting"

\* Recipes registers the server; Pi connects it now only if its MCP extension already started.
RecipesSessionStart ==
  /\ Running("recipes") /\ recipes = "idle"
  /\ registered' = TRUE
  /\ conn' = (IF mcpStarted THEN "connecting" ELSE conn)
  /\ IF Bug = "waitInSessionStart"
       THEN recipes' = "waiting" /\ next' = next
       ELSE recipes' = "done" /\ next' = next + 1
  /\ UNCHANGED <<order, server, mcpStarted, session>>

RecipesWaitConnected ==
  /\ Running("recipes") /\ recipes = "waiting" /\ conn = "connected"
  /\ recipes' = "done" /\ next' = next + 1
  /\ UNCHANGED <<order, server, registered, mcpStarted, conn, session>>

RecipesWaitTimesOut ==
  /\ Running("recipes") /\ recipes = "waiting" /\ conn # "connected"
  /\ session' = "failed"
  /\ UNCHANGED <<order, server, registered, mcpStarted, conn, next, recipes>>

\* Pi's MCP extension reads what is registered and connects it in the background.
McpSessionStart ==
  /\ Running("mcp")
  /\ mcpStarted' = TRUE
  /\ conn' = (IF registered THEN "connecting" ELSE conn)
  /\ next' = next + 1
  /\ UNCHANGED <<order, server, registered, recipes, session>>

Connect ==
  /\ conn = "connecting"
  /\ conn' = (IF server = "up" THEN "connected" ELSE "failed")
  /\ UNCHANGED <<order, server, registered, mcpStarted, next, recipes, session>>

\* Every session_start has run. With the fix, the required server is checked here.
BeforeAgentStart ==
  /\ next = 3 /\ session = "starting"
  /\ session' = (IF Bug = "none" THEN "checking" ELSE "running")
  /\ UNCHANGED <<order, server, registered, mcpStarted, conn, next, recipes>>

CheckConnected ==
  /\ session = "checking" /\ conn = "connected"
  /\ session' = "running"
  /\ UNCHANGED <<order, server, registered, mcpStarted, conn, next, recipes>>

CheckTimesOut ==
  /\ session = "checking" /\ conn # "connected"
  /\ session' = "failed"
  /\ UNCHANGED <<order, server, registered, mcpStarted, conn, next, recipes>>

Next ==
  \/ RecipesSessionStart \/ RecipesWaitConnected \/ RecipesWaitTimesOut
  \/ McpSessionStart \/ Connect
  \/ BeforeAgentStart \/ CheckConnected \/ CheckTimesOut

Spec == Init /\ [][Next]_vars

\* A session never fails while Pi has not begun to connect its server: such a failure is the
\* session waiting on itself, whatever the server would have done.
noFailBeforePiConnects == ~(session = "failed" /\ conn = "notStarted")

\* The first run starts only once the required server is connected.
failClosed == session = "running" => conn = "connected"

\* Witness: a session reaches its first run.
noRunStarts == session # "running"
=============================================================================
