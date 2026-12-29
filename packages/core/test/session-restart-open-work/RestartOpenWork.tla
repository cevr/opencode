-------------------------- MODULE RestartOpenWork --------------------------
\* A server restart starts a turn only where work is still open (src/session/execution/restart.ts, restart-wake.ts).
\* One session "w" with at most one background command, alarm and hand-back, and its parent "p", which may be owed w's
\* report. Init is every combination of them, so it holds each state a restart can find a session in:
\*   (a) mid-turn: turn = "running"                     (b) p idle, waiting on w: owed, w running
\*   (c) waiting on a command the restart hands over    (d) waiting on a command it kills: awaited, Restart picks which
\*   (e) alarm                                          (f) nothing
\*   (g) handback, its row written while no server reads it
\*   (h) idle, a command nothing waits on that the restart kills: ~awaited
\*   (i) idle, a command that ended by itself, untold, before the sweep found it: awaited or not (not: its parent
\*       has w's report, or w is a root asked for something else since)
\*   (j) idle, a command its session stopped, its row not settled before the restart
\*   (k) idle, a command the sweep watches that ends by itself before the server is ready
\*   (l) idle, a command its session's stop had not ended yet: the next server ends it, before or after it is ready
\*   (m) idle, a command the restart leaves alive with no daemon to know it (a daemon killed outright): awaited or not
\* A restart may cut a boot's sweep anywhere. "awaited" is the fact that some work waits on the command's end; which
\* stored rows decide it is the host's rule, and this law holds for any rule that decides it before the sweep.
\* The constants are the host's choices; each other value is a mutant with a configuration of its own.
EXTENDS Naturals

CONSTANTS
  MaxRestarts,
  WakeKilled,   \* "open": a killed command rings its session only when awaited. "every": always. "never": never.
  WakeEnded,    \* the same, for a command the sweep finds ended by itself: "open" or "every"
  FoundUntil,   \* a watched command's end is one the restart found, so it rings only when awaited, up to: "ready" (the server
                \* answers requests), "sweep" (the sweep's end) or "watch" (never: any watched end rings)
  WakeFinished, \* the same as WakeEnded, for a command whose stop the next server finished: "open" or "every"
  TellStopped,  \* the sweep tells a command its session stopped as it tells one that ended
  KeepNotice,   \* a killed command nothing waits on still leaves its notice in the inbox
  Rewatch,      \* the sweep watches a command that outlived the restart
  TellAlive,    \* a command no daemon knows that is still alive is told as running, not as cancelled
  Holds,        \* the sessions no doorbell starts a turn in while the sweep runs (SessionExecution holdStarts): those with
                \* a command it may tell them of ("told"), and those it is still to recover ("recovered")
  OneId         \* a notice has one ID, so admitting it again after a cut sweep admits nothing

VARIABLES
  server,     \* "up", "down", "sweep" (booting: no doorbell starts a turn yet) or "swept" (not yet ready: no prompt)
  restarts,
  turn,       \* session -> "idle", "running" or "cut" (the claim a dead server left)
  bell,       \* session -> it is owed a turn
  inbox,      \* session -> cause -> unread notices
  told,       \* session -> cause -> notices a turn took
  starts,     \* session -> cause -> turns started with this cause to start them
  idleTurn,   \* a turn started in a session with nothing open
  cmd,        \* "none", "live", "ended" (by itself), "endedSweep" or "endedSwept" (the same, watched, while the server is
              \* there), "killed" (by a restart), "stopping" (its session's stop is sent), "stopped" (by that stop),
              \* "carried" (still alive with that stop when a restart cut it) or "finished" (dead of it in a later server),
              \* "astray" (alive after a restart, and no daemon knows it)
  row,        \* the command's job row is still to settle
  awaited,
  noticed,    \* this sweep dealt with the notice of a command it found over (memory)
  watched,    \* this server watches the command (memory: gone with the server)
  owed,       \* p waits for w's report
  job,        \* the job row of w's report is still running: the next sweep takes w as one that owes it
  adopted,    \* this server runs that job, so w's report settles it (memory)
  held,       \* the sessions this sweep holds the starts of (memory)
  report,     \* "none", "row" (written, not delivered) or "sent"
  handback,   \* "none", "coming" (w's own child still works), "row" or "sent"
  alarm,
  prompted,   \* sessions the user has prompted
  untrue,     \* a command was told as cancelled while it was alive
  letter,     \* a plugin's own word of the lost command, which it sends when it likes: "none" or "sent"
  apart       \* the notice of a lost command started a turn after the one that read the plugin's letter of it

sweepVars == <<job, adopted, held>>
vars == <<sweepVars, server, restarts, turn, bell, inbox, told, starts, idleTurn, cmd, row, awaited, noticed,
          watched, owed, report, handback, alarm, prompted, untrue, letter, apart>>
Sessions == {"w", "p"}
Serving == server \in {"swept", "up"}
Early == {"endedSweep", "endedSwept"}
\* Where a doorbell starts a turn, and where a turn goes on: a held session's turn is one the sweep continued itself.
Starts(s) == Serving \/ (server = "sweep" /\ s \notin held)
Runs == Serving \/ server = "sweep"
\* "end" is told by the server that watched the command, "over" by a sweep that found it ended, "early" by the server
\* that watched it end before it was ready, "finish" by the one that finished its stop.
Causes == {"early", "finish", "end", "over", "stop", "kill", "alarm", "handback", "report", "prompt", "letter"}
Zero == [s \in Sessions |-> [c \in Causes |-> 0]]

Init ==
  /\ server = "up" /\ restarts = 0
  /\ turn \in {[s \in Sessions |-> "idle"], [s \in Sessions |-> IF s = "w" THEN "running" ELSE "idle"]}
  /\ bell = [s \in Sessions |-> FALSE]
  /\ inbox = Zero /\ told = Zero /\ starts = Zero /\ idleTurn = FALSE
  /\ cmd \in {"none", "live"} /\ row = (cmd = "live") /\ watched = (cmd = "live") /\ noticed = FALSE
  /\ awaited \in BOOLEAN /\ (awaited => cmd = "live")
  \* An idle child still owes its report only while something it waits on runs.
  /\ owed \in BOOLEAN /\ (owed => turn["w"] = "running" \/ awaited)
  /\ report = "none" /\ job = owed /\ adopted = owed /\ held = {}
  /\ handback \in {"none", "coming"}
  /\ alarm \in BOOLEAN
  /\ prompted = {} /\ untrue = FALSE /\ letter = "none" /\ apart = FALSE

\* What starts a turn: every cause but a command nothing waits on whose end the restart accounts for.
Opens(c) == c \in {"early", "finish", "kill", "over", "stop"} => awaited
Admit(s, c) == inbox' = [inbox EXCEPT ![s][c] = @ + 1]
Ring(s) == bell' = [bell EXCEPT ![s] = TRUE]

\* ---- the world -------------------------------------------------------------------------------------------------
\* A stop, a crash or an install, a boot's sweep included. The command dies with the server or is handed over.
Restart ==
  /\ server # "down" /\ restarts < MaxRestarts
  /\ server' = "down" /\ restarts' = restarts + 1
  /\ turn' = [s \in Sessions |-> IF turn[s] = "running" THEN "cut" ELSE turn[s]]
  /\ watched' = FALSE /\ noticed' = FALSE /\ adopted' = FALSE /\ held' = {}
  \* A finished stop whose server died before it told is one more stopped command.
  /\ cmd' \in (CASE cmd = "live" -> {"live", "killed", "astray"}
                 [] cmd = "astray" -> {"astray", "killed"}
                 [] cmd \in {"stopping", "carried"} -> {"stopped", "carried"}
                 [] cmd \in Early /\ row -> {"ended"}
                 [] cmd = "finished" /\ row -> {"stopped"}
                 [] OTHER -> {cmd})
  /\ UNCHANGED <<job, bell, inbox, told, starts, idleTurn, row, awaited, owed, report, handback, alarm, prompted,
                  untrue, letter, apart>>

\* A command no daemon knows dies unseen: no server will ever hold its end.
AstrayEnds ==
  /\ cmd = "astray" /\ cmd' = "killed"
  /\ UNCHANGED <<sweepVars, noticed, server, restarts, turn, bell, inbox, told, starts, idleTurn, row, awaited, watched,
                  owed, report, handback, alarm, prompted, untrue, letter, apart>>

CommandEnds ==
  /\ cmd = "live"
  /\ cmd' = (IF watched /\ server = "sweep" THEN "endedSweep"
             ELSE IF watched /\ server = "swept" THEN "endedSwept" ELSE "ended")
  /\ UNCHANGED <<sweepVars, noticed, server, restarts, turn, bell, inbox, told, starts, idleTurn, row, awaited, watched,
                  owed, report, handback, alarm, prompted, untrue, letter, apart>>

\* The session's own turn stops a command; a stopped command is waited on by nobody.
StopCommand ==
  /\ Serving /\ turn["w"] = "running" /\ cmd = "live" /\ ~awaited /\ cmd' \in {"stopped", "stopping"}
  /\ UNCHANGED <<sweepVars, noticed, server, restarts, turn, bell, inbox, told, starts, idleTurn, row, awaited, watched,
                  owed, report, handback, alarm, prompted, untrue, letter, apart>>

\* A command that ignored the stop dies of its second signal, in the server that sent the stop or in a later one.
StopEnds ==
  /\ \/ cmd = "stopping" /\ cmd' = "stopped"
     \/ cmd = "carried" /\ server # "down" /\ cmd' = "finished"
  /\ UNCHANGED <<sweepVars, noticed, server, restarts, turn, bell, inbox, told, starts, idleTurn, row, awaited, watched,
                  owed, report, handback, alarm, prompted, untrue, letter, apart>>

HandbackWritten ==
  /\ handback = "coming" /\ handback' = "row"
  /\ UNCHANGED <<sweepVars, noticed, server, restarts, turn, bell, inbox, told, starts, idleTurn, cmd, row, awaited,
                  watched, owed, report, alarm, prompted, untrue, letter, apart>>

Prompt(s) ==
  /\ server = "up" /\ s \notin prompted
  /\ prompted' = prompted \cup {s} /\ Admit(s, "prompt") /\ Ring(s)
  /\ UNCHANGED <<sweepVars, noticed, server, restarts, turn, told, starts, idleTurn, cmd, row, awaited, watched, owed,
                  report, handback, alarm, untrue, letter, apart>>

\* ---- the boot --------------------------------------------------------------------------------------------------
Boot ==
  /\ server = "down" /\ server' = "sweep"
  /\ held' = (IF "told" \in Holds /\ row THEN {"w"} ELSE {})
             \cup (IF "recovered" \in Holds THEN {s \in Sessions : turn[s] = "cut" \/ (s = "w" /\ job)} ELSE {})
  /\ UNCHANGED <<job, adopted, noticed, restarts, turn, bell, inbox, told, starts, idleTurn, cmd, row, awaited, watched,
                  owed, report, handback, alarm, prompted, untrue, letter, apart>>

\* The killed command's notice goes to the inbox and rings only as WakeKilled says; its row settles in a later write.
\* One still alive is told so by the same notice (one ID), with the same ring; as cancelled only when ~TellAlive.
TellKilled ==
  /\ server = "sweep" /\ cmd \in {"killed", "astray"} /\ row
  /\ ~noticed /\ noticed' = TRUE
  /\ untrue' = (untrue \/ (cmd = "astray" /\ ~TellAlive))
  /\ LET known == inbox["w"]["kill"] + told["w"]["kill"] > 0
         rings == WakeKilled = "every" \/ (WakeKilled = "open" /\ awaited)
     IN /\ IF (known /\ OneId) \/ (~KeepNotice /\ ~awaited) THEN UNCHANGED inbox ELSE Admit("w", "kill")
        /\ IF rings THEN Ring("w") ELSE UNCHANGED bell
  /\ UNCHANGED <<sweepVars, server, restarts, turn, told, starts, idleTurn, cmd, row, awaited, watched, owed, report,
                  handback, alarm, prompted, letter, apart>>

\* A command that ended by itself while no server watched it: its real end goes to the inbox, and rings only as
\* WakeEnded says.
TellOver ==
  /\ server = "sweep" /\ cmd = "ended" /\ row /\ ~watched
  /\ ~noticed /\ noticed' = TRUE
  /\ IF inbox["w"]["over"] + told["w"]["over"] > 0 /\ OneId THEN UNCHANGED inbox ELSE Admit("w", "over")
  /\ IF WakeEnded = "every" \/ awaited THEN Ring("w") ELSE UNCHANGED bell
  /\ UNCHANGED <<sweepVars, server, restarts, turn, told, starts, idleTurn, cmd, row, awaited, watched, owed, report,
                  handback, alarm, prompted, untrue, letter, apart>>

\* A command its session stopped: its row is closed and nobody is told.
DropStopped ==
  /\ server = "sweep" /\ cmd = "stopped" /\ row
  /\ ~noticed /\ noticed' = TRUE
  /\ IF TellStopped /\ inbox["w"]["stop"] + told["w"]["stop"] = 0
     THEN Admit("w", "stop") /\ (IF WakeEnded = "every" THEN Ring("w") ELSE UNCHANGED bell)
     ELSE UNCHANGED <<inbox, bell>>
  /\ UNCHANGED <<sweepVars, server, restarts, turn, told, starts, idleTurn, cmd, row, awaited, watched, owed, report,
                  handback, alarm, prompted, untrue, letter, apart>>

\* The plugin that waited on the command writes to its session at any time it runs: however far the sweep is, after it,
\* or only under a later server.
LetterArrives ==
  /\ server # "down" /\ cmd \in {"killed", "astray"} /\ awaited /\ letter = "none" /\ letter' = "sent"
  /\ Admit("w", "letter") /\ Ring("w")
  /\ UNCHANGED <<sweepVars, noticed, server, restarts, turn, told, starts, idleTurn, cmd, row, awaited, watched, owed,
                  report, handback, alarm, prompted, untrue, apart>>

SettleRow ==
  /\ server = "sweep" /\ cmd \in {"killed", "astray", "ended", "stopped"} /\ row
  /\ noticed /\ row' = FALSE
  /\ UNCHANGED <<sweepVars, noticed, server, restarts, turn, bell, inbox, told, starts, idleTurn, cmd, awaited, watched,
                  owed, report, handback, alarm, prompted, untrue, letter, apart>>

\* A command that lives is watched again; nothing is rung for it here.
Watch ==
  /\ Rewatch /\ server = "sweep" /\ row /\ ~watched /\ cmd \in {"live", "carried"}
  /\ watched' = TRUE
  /\ UNCHANGED <<sweepVars, noticed, server, restarts, turn, bell, inbox, told, starts, idleTurn, cmd, row, awaited,
                  owed, report, handback, alarm, prompted, untrue, letter, apart>>

\* A cut turn goes on as the same turn, once its command is told or watched.
Swept == row => (cmd \in {"live", "ended", "carried", "finished"} \cup Early /\ (watched \/ ~Rewatch))
Resume(s) ==
  /\ server = "sweep" /\ Swept /\ turn[s] = "cut"
  /\ turn' = [turn EXCEPT ![s] = "running"]
  /\ adopted' = (adopted \/ (s = "w" /\ job))
  /\ UNCHANGED <<job, held, noticed, server, restarts, bell, inbox, told, starts, idleTurn, cmd, row, awaited, watched,
                  owed, report, handback, alarm, prompted, untrue, letter, apart>>

\* An idle child whose job row still runs is taken up as one that owes its report. With the report given it would be a
\* turn for nothing. One already in a turn is left to that turn.
Adopt ==
  /\ server = "sweep" /\ Swept /\ job /\ ~adopted /\ turn["w"] = "idle"
  /\ adopted' = TRUE /\ idleTurn' = (idleTurn \/ ~owed)
  /\ UNCHANGED <<job, held, noticed, server, restarts, turn, bell, inbox, told, starts, cmd, row, awaited, watched,
                  owed, report, handback, alarm, prompted, untrue, letter, apart>>

Up ==
  /\ server = "sweep" /\ Swept /\ \A s \in Sessions : turn[s] # "cut"
  /\ job => adopted \/ turn["w"] = "running"
  /\ server' = "swept" /\ held' = {}
  /\ UNCHANGED <<job, adopted, noticed, restarts, turn, bell, inbox, told, starts, idleTurn, cmd, row, awaited, watched,
                  owed, report, handback, alarm, prompted, untrue, letter, apart>>

Ready ==
  /\ server = "swept" /\ server' = "up"
  /\ UNCHANGED <<sweepVars, noticed, restarts, turn, bell, inbox, told, starts, idleTurn, cmd, row, awaited, watched,
                  owed, report, handback, alarm, prompted, untrue, letter, apart>>

\* A watched command that ended before the server was ready: its real end goes to the inbox, and rings only when awaited
\* or when FoundUntil leaves it out.
TellEarly ==
  /\ server # "down" /\ watched /\ row /\ cmd \in Early
  /\ Admit("w", "early") /\ row' = FALSE
  /\ IF awaited \/ FoundUntil = "watch" \/ (FoundUntil = "sweep" /\ cmd = "endedSwept") THEN Ring("w") ELSE UNCHANGED bell
  /\ UNCHANGED <<sweepVars, noticed, server, restarts, turn, told, starts, idleTurn, cmd, awaited, watched, owed,
                  report, handback, alarm, prompted, untrue, letter, apart>>

\* A stop from before the restart, finished here at any time.
TellFinished ==
  /\ server # "down" /\ row /\ cmd = "finished"
  /\ Admit("w", "finish") /\ row' = FALSE
  /\ IF awaited \/ WakeFinished = "every" THEN Ring("w") ELSE UNCHANGED bell
  /\ UNCHANGED <<sweepVars, noticed, server, restarts, turn, told, starts, idleTurn, cmd, awaited, watched, owed,
                  report, handback, alarm, prompted, untrue, letter, apart>>

\* ---- a running server ------------------------------------------------------------------------------------------
TellEnd ==
  /\ Serving /\ watched /\ row /\ cmd = "ended"
  /\ Admit("w", "end") /\ Ring("w") /\ row' = FALSE
  /\ UNCHANGED <<sweepVars, noticed, server, restarts, turn, told, starts, idleTurn, cmd, awaited, watched, owed,
                  report, handback, alarm, prompted, untrue, letter, apart>>

\* The server that stopped the command closes its row with the stop's own answer.
SettleStopped ==
  /\ Serving /\ row /\ cmd = "stopped" /\ row' = FALSE
  /\ UNCHANGED <<sweepVars, noticed, server, restarts, turn, bell, inbox, told, starts, idleTurn, cmd, awaited, watched,
                  owed, report, handback, alarm, prompted, untrue, letter, apart>>

AlarmFires ==
  /\ Serving /\ alarm /\ alarm' = FALSE
  /\ Admit("w", "alarm") /\ Ring("w")
  /\ UNCHANGED <<sweepVars, noticed, server, restarts, turn, told, starts, idleTurn, cmd, row, awaited, watched, owed,
                  report, handback, prompted, untrue, letter, apart>>

DeliverHandback ==
  /\ server # "down" /\ handback = "row" /\ handback' = "sent"
  /\ Admit("w", "handback") /\ Ring("w")
  /\ UNCHANGED <<sweepVars, noticed, server, restarts, turn, told, starts, idleTurn, cmd, row, awaited, watched, owed,
                  report, alarm, prompted, untrue, letter, apart>>

DeliverReport ==
  /\ server # "down" /\ report = "row" /\ report' = "sent"
  /\ Admit("p", "report") /\ Ring("p")
  /\ UNCHANGED <<sweepVars, noticed, server, restarts, turn, told, starts, idleTurn, cmd, row, awaited, watched, owed,
                  handback, alarm, prompted, untrue, letter, apart>>

\* A turn takes everything unread, a quiet notice too: the next turn tells it, whoever started that turn.
Read(s) ==
  /\ told' = [told EXCEPT ![s] = [c \in Causes |-> @[c] + inbox[s][c]]]
  /\ inbox' = [inbox EXCEPT ![s] = [c \in Causes |-> 0]]
  /\ bell' = [bell EXCEPT ![s] = FALSE]

StartTurn(s) ==
  /\ Starts(s) /\ turn[s] = "idle" /\ bell[s]
  /\ turn' = [turn EXCEPT ![s] = "running"]
  /\ LET why == {c \in Causes : inbox[s][c] > 0 /\ Opens(c)}
     IN /\ apart' = (apart \/ ("kill" \in why /\ told[s]["letter"] > 0))
        /\ idleTurn' = (idleTurn \/ why = {})
        /\ starts' = [starts EXCEPT ![s] = [c \in Causes |-> IF c \in why THEN @[c] + 1 ELSE @[c]]]
  /\ Read(s)
  /\ UNCHANGED <<sweepVars, noticed, server, restarts, cmd, row, awaited, watched, owed, report, handback, alarm,
                  prompted, untrue, letter>>

Steer(s) ==
  /\ Runs /\ turn[s] = "running" /\ \E c \in Causes : inbox[s][c] > 0
  /\ Read(s)
  /\ UNCHANGED <<sweepVars, noticed, server, restarts, turn, starts, idleTurn, cmd, row, awaited, watched, owed, report,
                  handback, alarm, prompted, untrue, letter, apart>>

\* A child's report waits for the command it waits on: its end, or its death, must have been told first.
Waiting == awaited /\ told["w"]["end"] + told["w"]["early"] + told["w"]["over"] + told["w"]["kill"] = 0
EndTurn(s) ==
  /\ Runs /\ turn[s] = "running" /\ \A c \in Causes : inbox[s][c] = 0
  /\ turn' = [turn EXCEPT ![s] = "idle"]
  /\ IF s = "w" /\ owed /\ ~Waiting
     \* The report settles the job this server runs. One it does not know stays as it was.
     THEN report' = "row" /\ owed' = FALSE /\ job' = (job /\ ~adopted)
     ELSE UNCHANGED <<report, owed, job>>
  /\ UNCHANGED <<adopted, held, noticed, server, restarts, bell, inbox, told, starts, idleTurn, cmd, row, awaited,
                  watched, handback, alarm, prompted, untrue, letter, apart>>

Host ==
  \/ TellOver \/ TellEarly \/ TellFinished \/ DropStopped \/ SettleStopped \/ Ready
  \/ Boot \/ TellKilled \/ LetterArrives \/ SettleRow \/ Watch \/ Adopt \/ Up \/ TellEnd \/ AlarmFires
  \/ DeliverHandback \/ DeliverReport \/ \E s \in Sessions : Resume(s) \/ StartTurn(s) \/ Steer(s) \/ EndTurn(s)
Next == Host \/ Restart \/ CommandEnds \/ AstrayEnds \/ StopCommand \/ StopEnds \/ HandbackWritten \/ \E s \in Sessions : Prompt(s)
Fair ==
  /\ WF_vars(Boot) /\ WF_vars(TellKilled) /\ WF_vars(SettleRow) /\ WF_vars(Watch) /\ WF_vars(Adopt)
  /\ WF_vars(Up) /\ WF_vars(TellEnd)
  /\ WF_vars(AlarmFires) /\ WF_vars(DeliverHandback) /\ WF_vars(DeliverReport)
  /\ WF_vars(TellOver) /\ WF_vars(DropStopped) /\ WF_vars(SettleStopped)
  /\ WF_vars(Ready) /\ WF_vars(TellEarly) /\ WF_vars(TellFinished) /\ WF_vars(StopEnds)
  /\ WF_vars(CommandEnds) /\ WF_vars(HandbackWritten)
  /\ \A s \in Sessions : WF_vars(Resume(s)) /\ WF_vars(StartTurn(s)) /\ WF_vars(Steer(s)) /\ WF_vars(EndTurn(s))
Spec == Init /\ [][Next]_vars /\ Fair

\* ---- the law ---------------------------------------------------------------------------------------------------
\* 1. No turn starts in a session with nothing open.
NoIdleTurn == ~idleTurn
\* A command is told as cancelled only when it is gone.
CancelledIsGone == ~untrue
\* 5. The notice of a lost command starts no turn after the letter's: a turn that starts has both, if both were sent. A
\* letter first sent once the notice's turn is over starts its own: when a plugin writes is not the host's to order.
OneTurn == ~apart
\* 3. A killed command whose row is settled is told, or waits unread for its session's next turn.
KilledIsKept == cmd \in {"killed", "astray"} /\ ~row => inbox["w"]["kill"] + told["w"]["kill"] > 0
\* 3. So is one that ended by itself.
EndIsKept ==
  cmd \in {"ended"} \cup Early /\ ~row => \E c \in {"end", "over", "early"} : inbox["w"][c] + told["w"][c] > 0
\* 3. And one whose stop a later server finished: the call that sent the stop never answered.
FinishIsKept == cmd = "finished" /\ ~row => inbox["w"]["finish"] + told["w"]["finish"] > 0
\* A command its session stopped is told to nobody, unless a later server had to finish the stop (FinishIsKept).
StoppedIsUntold == inbox["w"]["stop"] + told["w"]["stop"] = 0
\* 2, 3, 4, 5. Nothing is told twice, and no cause starts two turns.
Once == \A s \in Sessions, c \in Causes : inbox[s][c] + told[s][c] <= 1 /\ starts[s][c] <= 1
\* 2. A command that lives past the restart is told by its own end; one a sweep found ended is told, or waits unread for
\* the session's next turn if nothing waits on it.
EndIsTold ==
  (cmd \in {"ended"} \cup Early) ~> \/ told["w"]["end"] + told["w"]["over"] + told["w"]["early"] = 1
                                    \/ ~awaited /\ inbox["w"]["over"] + inbox["w"]["early"] = 1
\* 3. A command something waits on is told when the restart killed it, with nobody else starting a turn.
AwaitedKillIsTold == (cmd \in {"killed", "astray"} /\ awaited) ~> (told["w"]["kill"] = 1)
\* 4. The parent gets the report it waits for, a hand-back and an alarm reach their session, a cut turn goes on.
ReportArrives == owed ~> (told["p"]["report"] = 1)
HandbackArrives == (handback # "none") ~> (told["w"]["handback"] = 1)
AlarmArrives == alarm ~> (told["w"]["alarm"] = 1)
\* 5. In the end every turn has ended and none is owed.
Settles == <>[](server = "up" /\ \A s \in Sessions : turn[s] = "idle" /\ ~bell[s])
=============================================================================
