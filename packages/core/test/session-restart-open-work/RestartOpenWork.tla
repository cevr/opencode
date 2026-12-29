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
\* A restart may cut a boot's sweep anywhere. "awaited" is the fact that some work waits on the command's end; which
\* stored rows decide it is the host's rule, and this law holds for any rule that decides it before the sweep.
\* The constants are the host's choices; each other value is a mutant with a configuration of its own.
EXTENDS Naturals

CONSTANTS
  MaxRestarts,
  WakeKilled,   \* "open": a killed command rings its session only when awaited. "every": always. "never": never.
  WakeEnded,    \* the same, for a command the sweep finds ended by itself: "open" or "every"
  TellStopped,  \* the sweep tells a command its session stopped as it tells one that ended
  KeepNotice,   \* a killed command nothing waits on still leaves its notice in the inbox
  Rewatch,      \* the sweep watches a command that outlived the restart
  OneId         \* a notice has one ID, so admitting it again after a cut sweep admits nothing

VARIABLES
  server,     \* "up", "down" or "sweep" (booting: no doorbell starts a turn yet)
  restarts,
  turn,       \* session -> "idle", "running" or "cut" (the claim a dead server left)
  bell,       \* session -> it is owed a turn
  inbox,      \* session -> cause -> unread notices
  told,       \* session -> cause -> notices a turn took
  starts,     \* session -> cause -> turns started with this cause to start them
  idleTurn,   \* a turn started in a session with nothing open
  cmd,        \* "none", "live", "ended" (by itself), "killed" (by a restart) or "stopped" (by its session)
  row,        \* the command's job row is still to settle
  awaited,
  noticed,    \* this sweep dealt with the notice of a command it found over (memory)
  watched,    \* this server watches the command (memory: gone with the server)
  owed,       \* p waits for w's report
  report,     \* "none", "row" (written, not delivered) or "sent"
  handback,   \* "none", "coming" (w's own child still works), "row" or "sent"
  alarm,
  prompted    \* sessions the user has prompted

vars == <<server, restarts, turn, bell, inbox, told, starts, idleTurn, cmd, row, awaited, noticed, watched, owed,
          report, handback, alarm, prompted>>
Sessions == {"w", "p"}
\* "end" is told by the server that watched the command, "over" by a sweep that found it ended.
Causes == {"end", "over", "stop", "kill", "alarm", "handback", "report", "prompt"}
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
  /\ report = "none"
  /\ handback \in {"none", "coming"}
  /\ alarm \in BOOLEAN
  /\ prompted = {}

\* What starts a turn: every cause but a command nothing waits on that a sweep found over.
Opens(c) == c \in {"kill", "over", "stop"} => awaited
Admit(s, c) == inbox' = [inbox EXCEPT ![s][c] = @ + 1]
Ring(s) == bell' = [bell EXCEPT ![s] = TRUE]

\* ---- the world -------------------------------------------------------------------------------------------------
\* A stop, a crash or an install, a boot's sweep included. The command dies with the server or is handed over.
Restart ==
  /\ server \in {"up", "sweep"} /\ restarts < MaxRestarts
  /\ server' = "down" /\ restarts' = restarts + 1
  /\ turn' = [s \in Sessions |-> IF turn[s] = "running" THEN "cut" ELSE turn[s]]
  /\ watched' = FALSE /\ noticed' = FALSE
  /\ cmd' \in (IF cmd = "live" THEN {"live", "killed"} ELSE {cmd})
  /\ UNCHANGED <<bell, inbox, told, starts, idleTurn, row, awaited, owed, report, handback, alarm, prompted>>

CommandEnds ==
  /\ cmd = "live" /\ cmd' = "ended"
  /\ UNCHANGED <<noticed, server, restarts, turn, bell, inbox, told, starts, idleTurn, row, awaited, watched, owed,
                 report, handback, alarm, prompted>>

\* The session's own turn stops a command; a stopped command is waited on by nobody.
StopCommand ==
  /\ server = "up" /\ turn["w"] = "running" /\ cmd = "live" /\ ~awaited /\ cmd' = "stopped"
  /\ UNCHANGED <<noticed, server, restarts, turn, bell, inbox, told, starts, idleTurn, row, awaited, watched, owed,
                 report, handback, alarm, prompted>>

HandbackWritten ==
  /\ handback = "coming" /\ handback' = "row"
  /\ UNCHANGED <<noticed, server, restarts, turn, bell, inbox, told, starts, idleTurn, cmd, row, awaited, watched,
                 owed, report, alarm, prompted>>

Prompt(s) ==
  /\ server = "up" /\ s \notin prompted
  /\ prompted' = prompted \cup {s} /\ Admit(s, "prompt") /\ Ring(s)
  /\ UNCHANGED <<noticed, server, restarts, turn, told, starts, idleTurn, cmd, row, awaited, watched, owed, report,
                 handback, alarm>>

\* ---- the boot --------------------------------------------------------------------------------------------------
Boot ==
  /\ server = "down" /\ server' = "sweep"
  /\ UNCHANGED <<noticed, restarts, turn, bell, inbox, told, starts, idleTurn, cmd, row, awaited, watched, owed,
                 report, handback, alarm, prompted>>

\* The killed command's notice goes to the inbox and rings only as WakeKilled says; its row settles in a later write.
TellKilled ==
  /\ server = "sweep" /\ cmd = "killed" /\ row
  /\ ~noticed /\ noticed' = TRUE
  /\ LET known == inbox["w"]["kill"] + told["w"]["kill"] > 0
         rings == WakeKilled = "every" \/ (WakeKilled = "open" /\ awaited)
     IN /\ IF (known /\ OneId) \/ (~KeepNotice /\ ~awaited) THEN UNCHANGED inbox ELSE Admit("w", "kill")
        /\ IF rings THEN Ring("w") ELSE UNCHANGED bell
  /\ UNCHANGED <<server, restarts, turn, told, starts, idleTurn, cmd, row, awaited, watched, owed, report, handback,
                 alarm, prompted>>

\* A command that ended by itself while no server watched it: its real end goes to the inbox, and rings only as
\* WakeEnded says.
TellOver ==
  /\ server = "sweep" /\ cmd = "ended" /\ row /\ ~watched
  /\ ~noticed /\ noticed' = TRUE
  /\ IF inbox["w"]["over"] + told["w"]["over"] > 0 /\ OneId THEN UNCHANGED inbox ELSE Admit("w", "over")
  /\ IF WakeEnded = "every" \/ awaited THEN Ring("w") ELSE UNCHANGED bell
  /\ UNCHANGED <<server, restarts, turn, told, starts, idleTurn, cmd, row, awaited, watched, owed, report, handback,
                 alarm, prompted>>

\* A command its session stopped: its row is closed and nobody is told.
DropStopped ==
  /\ server = "sweep" /\ cmd = "stopped" /\ row
  /\ ~noticed /\ noticed' = TRUE
  /\ IF TellStopped /\ inbox["w"]["stop"] + told["w"]["stop"] = 0
     THEN Admit("w", "stop") /\ (IF WakeEnded = "every" THEN Ring("w") ELSE UNCHANGED bell)
     ELSE UNCHANGED <<inbox, bell>>
  /\ UNCHANGED <<server, restarts, turn, told, starts, idleTurn, cmd, row, awaited, watched, owed, report, handback,
                 alarm, prompted>>

SettleRow ==
  /\ server = "sweep" /\ cmd \in {"killed", "ended", "stopped"} /\ row
  /\ noticed /\ row' = FALSE
  /\ UNCHANGED <<noticed, server, restarts, turn, bell, inbox, told, starts, idleTurn, cmd, awaited, watched, owed,
                 report, handback, alarm, prompted>>

\* A command that lives is watched again; nothing is rung for it here.
Watch ==
  /\ Rewatch /\ server = "sweep" /\ row /\ ~watched /\ cmd = "live"
  /\ watched' = TRUE
  /\ UNCHANGED <<noticed, server, restarts, turn, bell, inbox, told, starts, idleTurn, cmd, row, awaited, owed,
                 report, handback, alarm, prompted>>

\* A cut turn goes on as the same turn, once its command is told or watched.
Swept == row => (cmd \in {"live", "ended"} /\ (watched \/ ~Rewatch))
Resume(s) ==
  /\ server = "sweep" /\ Swept /\ turn[s] = "cut"
  /\ turn' = [turn EXCEPT ![s] = "running"]
  /\ UNCHANGED <<noticed, server, restarts, bell, inbox, told, starts, idleTurn, cmd, row, awaited, watched, owed,
                 report, handback, alarm, prompted>>

Up ==
  /\ server = "sweep" /\ Swept /\ \A s \in Sessions : turn[s] # "cut"
  /\ server' = "up"
  /\ UNCHANGED <<noticed, restarts, turn, bell, inbox, told, starts, idleTurn, cmd, row, awaited, watched, owed,
                 report, handback, alarm, prompted>>

\* ---- a running server ------------------------------------------------------------------------------------------
TellEnd ==
  /\ server = "up" /\ watched /\ row /\ cmd = "ended"
  /\ Admit("w", "end") /\ Ring("w") /\ row' = FALSE
  /\ UNCHANGED <<noticed, server, restarts, turn, told, starts, idleTurn, cmd, awaited, watched, owed, report,
                 handback, alarm, prompted>>

\* The server that stopped the command closes its row with the stop's own answer.
SettleStopped ==
  /\ server = "up" /\ row /\ cmd = "stopped" /\ row' = FALSE
  /\ UNCHANGED <<noticed, server, restarts, turn, bell, inbox, told, starts, idleTurn, cmd, awaited, watched, owed,
                 report, handback, alarm, prompted>>

AlarmFires ==
  /\ server = "up" /\ alarm /\ alarm' = FALSE
  /\ Admit("w", "alarm") /\ Ring("w")
  /\ UNCHANGED <<noticed, server, restarts, turn, told, starts, idleTurn, cmd, row, awaited, watched, owed, report,
                 handback, prompted>>

DeliverHandback ==
  /\ server \in {"up", "sweep"} /\ handback = "row" /\ handback' = "sent"
  /\ Admit("w", "handback") /\ Ring("w")
  /\ UNCHANGED <<noticed, server, restarts, turn, told, starts, idleTurn, cmd, row, awaited, watched, owed, report,
                 alarm, prompted>>

DeliverReport ==
  /\ server \in {"up", "sweep"} /\ report = "row" /\ report' = "sent"
  /\ Admit("p", "report") /\ Ring("p")
  /\ UNCHANGED <<noticed, server, restarts, turn, told, starts, idleTurn, cmd, row, awaited, watched, owed, handback,
                 alarm, prompted>>

\* A turn takes everything unread, a quiet notice too: the next turn tells it, whoever started that turn.
Read(s) ==
  /\ told' = [told EXCEPT ![s] = [c \in Causes |-> @[c] + inbox[s][c]]]
  /\ inbox' = [inbox EXCEPT ![s] = [c \in Causes |-> 0]]
  /\ bell' = [bell EXCEPT ![s] = FALSE]

StartTurn(s) ==
  /\ server = "up" /\ turn[s] = "idle" /\ bell[s]
  /\ turn' = [turn EXCEPT ![s] = "running"]
  /\ LET why == {c \in Causes : inbox[s][c] > 0 /\ Opens(c)}
     IN /\ idleTurn' = (idleTurn \/ why = {})
        /\ starts' = [starts EXCEPT ![s] = [c \in Causes |-> IF c \in why THEN @[c] + 1 ELSE @[c]]]
  /\ Read(s)
  /\ UNCHANGED <<noticed, server, restarts, cmd, row, awaited, watched, owed, report, handback, alarm, prompted>>

Steer(s) ==
  /\ server = "up" /\ turn[s] = "running" /\ \E c \in Causes : inbox[s][c] > 0
  /\ Read(s)
  /\ UNCHANGED <<noticed, server, restarts, turn, starts, idleTurn, cmd, row, awaited, watched, owed, report,
                 handback, alarm, prompted>>

\* A child's report waits for the command it waits on: its end, or its death, must have been told first.
Waiting == awaited /\ told["w"]["end"] + told["w"]["over"] + told["w"]["kill"] = 0
EndTurn(s) ==
  /\ server = "up" /\ turn[s] = "running" /\ \A c \in Causes : inbox[s][c] = 0
  /\ turn' = [turn EXCEPT ![s] = "idle"]
  /\ IF s = "w" /\ owed /\ ~Waiting
     THEN report' = "row" /\ owed' = FALSE
     ELSE UNCHANGED <<report, owed>>
  /\ UNCHANGED <<noticed, server, restarts, bell, inbox, told, starts, idleTurn, cmd, row, awaited, watched, handback,
                 alarm, prompted>>

Host ==
  \/ TellOver \/ DropStopped \/ SettleStopped
  \/ Boot \/ TellKilled \/ SettleRow \/ Watch \/ Up \/ TellEnd \/ AlarmFires \/ DeliverHandback \/ DeliverReport
  \/ \E s \in Sessions : Resume(s) \/ StartTurn(s) \/ Steer(s) \/ EndTurn(s)
Next == Host \/ Restart \/ CommandEnds \/ StopCommand \/ HandbackWritten \/ \E s \in Sessions : Prompt(s)
Fair ==
  /\ WF_vars(Boot) /\ WF_vars(TellKilled) /\ WF_vars(SettleRow) /\ WF_vars(Watch) /\ WF_vars(Up) /\ WF_vars(TellEnd)
  /\ WF_vars(AlarmFires) /\ WF_vars(DeliverHandback) /\ WF_vars(DeliverReport)
  /\ WF_vars(TellOver) /\ WF_vars(DropStopped) /\ WF_vars(SettleStopped)
  /\ WF_vars(CommandEnds) /\ WF_vars(HandbackWritten)
  /\ \A s \in Sessions : WF_vars(Resume(s)) /\ WF_vars(StartTurn(s)) /\ WF_vars(Steer(s)) /\ WF_vars(EndTurn(s))
Spec == Init /\ [][Next]_vars /\ Fair

\* ---- the law ---------------------------------------------------------------------------------------------------
\* 1. No turn starts in a session with nothing open.
NoIdleTurn == ~idleTurn
\* 3. A killed command whose row is settled is told, or waits unread for its session's next turn.
KilledIsKept == cmd = "killed" /\ ~row => inbox["w"]["kill"] + told["w"]["kill"] > 0
\* 3. So is one that ended by itself.
EndIsKept == cmd = "ended" /\ ~row => \E c \in {"end", "over"} : inbox["w"][c] + told["w"][c] > 0
\* A command its session stopped is told to nobody.
StoppedIsUntold == inbox["w"]["stop"] + told["w"]["stop"] = 0
\* 2, 3, 4, 5. Nothing is told twice, and no cause starts two turns.
Once == \A s \in Sessions, c \in Causes : inbox[s][c] + told[s][c] <= 1 /\ starts[s][c] <= 1
\* 2. A command that lives past the restart is told by its own end; one a sweep found ended is told, or waits unread for
\* the session's next turn if nothing waits on it.
EndIsTold ==
  (cmd = "ended") ~> \/ told["w"]["end"] + told["w"]["over"] = 1
                     \/ ~awaited /\ inbox["w"]["over"] = 1
\* 3. A command something waits on is told when the restart killed it, with nobody else starting a turn.
AwaitedKillIsTold == (cmd = "killed" /\ awaited) ~> (told["w"]["kill"] = 1)
\* 4. The parent gets the report it waits for, a hand-back and an alarm reach their session, a cut turn goes on.
ReportArrives == owed ~> (told["p"]["report"] = 1)
HandbackArrives == (handback # "none") ~> (told["w"]["handback"] = 1)
AlarmArrives == alarm ~> (told["w"]["alarm"] = 1)
\* 5. In the end every turn has ended and none is owed.
Settles == <>[](server = "up" /\ \A s \in Sessions : turn[s] = "idle" /\ ~bell[s])
=============================================================================
