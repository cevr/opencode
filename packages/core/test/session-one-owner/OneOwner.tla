---------------------------------------- MODULE OneOwner ----------------------------------------
\* One session in one store, and the servers that may drain it: the background service, the service that follows it
\* after a restart or a crash, and the private servers two command-line runs start (`opencode run -s`).
\*
\* The law: a session is drained only by the server the store names as its owner. The name passes on only when the owner
\* gave it up (its turn ended) or is gone (its process is dead), never because the owner is slow to answer.
\*
\* What the code does before the law (Rule = "anyone"): `run` finds the service by a 2 s probe
\* (ServerConnection.resolve, Service.discover), takes a service that does not answer as none, and starts a private
\* server on the same store. Its prompt claims the session with no look at who holds it (SessionDoorbell.claimAndTake,
\* SessionStore.claim) and both drain it.
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  Runs,         \* the private servers of command-line runs
  MaxPrompts,
  MaxStalls,
  MaxCalls,     \* tool calls in one turn of one drain
  RunStarts,    \* a run starts its server at "any" time, or only while the service is "stalled" or is "dead"
  Rule,         \* who may take a session: "owner" (the law) or "anyone" (today)
  Gone,         \* the owner is gone when it is "dead", or already when it is "silent" (a lease that runs out)
                \* or was "told" to stop
  Atomic,       \* taking a session reads and writes its owner in one step
  Passes,       \* a dead owner's session may be taken
  Watch,        \* a running service looks for sessions whose owner is gone: "always", or only at its "boot"
  EndLooks      \* giving a session up looks for waiting input in the same step

VARIABLES
  proc,         \* server -> "off", "up", "stalled" (alive, answers nothing), "leaving" (told to stop), "dead"
  owner,        \* stored: the server that holds the session, or "none"
  open,         \* stored: a turn began and has not ended (the claim)
  turn,         \* stored: the last turn begun
  inbox,        \* stored: prompts no turn took
  hist,         \* stored: tool calls and results in the order they were written
  drain,        \* memory: the turn this server drains, 0 for none
  call,         \* memory: the call this server waits on, 0 for none
  left,         \* memory: the calls this drain may still make
  wants,        \* memory: this server is to try for the session
  saw,          \* memory: it read that it may take it (only when not Atomic)
  prompts, stalls

vars == <<proc, owner, open, turn, inbox, hist, drain, call, left, wants, saw, prompts, stalls>>

Services == {"service", "next"}
Servers == Services \cup Runs
Alive(s) == proc[s] \in {"up", "stalled", "leaving"}
IsGone(s) == s # "none" /\ (proc[s] = "dead" \/ (Gone = "silent" /\ proc[s] = "stalled")
                             \/ (Gone = "told" /\ proc[s] = "leaving"))
MayTake(s) ==
  \/ Rule = "anyone"
  \/ owner \in {"none", s}
  \/ Passes /\ IsGone(owner)
Owed == open \/ inbox > 0

Init ==
  /\ proc = [s \in Servers |-> IF s = "service" THEN "up" ELSE "off"]
  /\ owner = "none" /\ open = FALSE /\ turn = 0 /\ inbox = 0 /\ hist = <<>>
  /\ drain = [s \in Servers |-> 0] /\ call = [s \in Servers |-> 0] /\ left = [s \in Servers |-> 0]
  /\ wants = [s \in Servers |-> FALSE] /\ saw = [s \in Servers |-> FALSE]
  /\ prompts = 0 /\ stalls = 0

Stored == <<owner, open, turn, inbox, hist>>
Forget(s) ==
  /\ drain' = [drain EXCEPT ![s] = 0] /\ call' = [call EXCEPT ![s] = 0] /\ left' = [left EXCEPT ![s] = 0]
  /\ wants' = [wants EXCEPT ![s] = FALSE] /\ saw' = [saw EXCEPT ![s] = FALSE]

\* ---- processes -------------------------------------------------------------------------------------------------
\* A run may start its server whatever the service does (it did not answer, or --standalone asked for one); the traces of
\* today's code show the first. The next
\* service starts only once the last one's process is dead: the client's stop waits for that, and one port admits one.
\* Its boot sweep looks at the session.
Start(s) ==
  /\ proc[s] = "off" /\ (s = "next" => proc["service"] = "dead")
  /\ (s \in Runs /\ RunStarts # "any" => proc["service"] = RunStarts)
  /\ proc' = [proc EXCEPT ![s] = "up"]
  /\ wants' = [wants EXCEPT ![s] = s = "next"]
  /\ UNCHANGED <<Stored, drain, call, left, saw, prompts, stalls>>
Stall(s) ==
  /\ proc[s] = "up" /\ stalls < MaxStalls
  /\ proc' = [proc EXCEPT ![s] = "stalled"] /\ stalls' = stalls + 1
  /\ UNCHANGED <<Stored, drain, call, left, wants, saw, prompts>>
GoOn(s) ==
  /\ proc[s] = "stalled" /\ proc' = [proc EXCEPT ![s] = "up"]
  /\ UNCHANGED <<Stored, drain, call, left, wants, saw, prompts, stalls>>
\* Killed, whatever it was doing. The last service stays, so that somebody is there to take what is left.
Crash(s) ==
  /\ s # "next" /\ Alive(s)
  /\ proc' = [proc EXCEPT ![s] = "dead"] /\ Forget(s)
  /\ UNCHANGED <<Stored, prompts, stalls>>
\* A restart or an install: the service is told to stop, may still write what its tools gave, then its process ends.
\* Its open turn stays open in the store, for the next service.
Leave ==
  /\ proc["service"] = "up" /\ proc' = [proc EXCEPT !["service"] = "leaving"]
  /\ UNCHANGED <<Stored, drain, call, left, wants, saw, prompts, stalls>>
Exit ==
  /\ proc["service"] = "leaving" /\ proc' = [proc EXCEPT !["service"] = "dead"] /\ Forget("service")
  /\ UNCHANGED <<Stored, prompts, stalls>>
\* A run's server ends with its command: its turn is over, or it was refused.
RunEnds(s) ==
  /\ s \in Runs /\ proc[s] = "up" /\ drain[s] = 0 /\ ~wants[s]
  /\ proc' = [proc EXCEPT ![s] = "dead"] /\ Forget(s)
  /\ UNCHANGED <<Stored, prompts, stalls>>

\* ---- the session -----------------------------------------------------------------------------------------------
\* The prompt is stored, and rings, before the server that got it tries for the session.
Prompt(s) ==
  /\ proc[s] = "up" /\ prompts < MaxPrompts
  /\ prompts' = prompts + 1 /\ inbox' = inbox + 1 /\ wants' = [wants EXCEPT ![s] = TRUE]
  /\ UNCHANGED <<proc, owner, open, turn, hist, drain, call, left, saw, stalls>>
\* A running service finds work whose owner is gone, or that nobody holds.
Look(s) ==
  /\ Watch = "always" /\ s \in Services /\ proc[s] = "up" /\ drain[s] = 0 /\ ~wants[s]
  /\ Owed /\ owner # s /\ MayTake(s) /\ Rule = "owner"
  /\ wants' = [wants EXCEPT ![s] = TRUE]
  /\ UNCHANGED <<proc, Stored, drain, call, left, saw, prompts, stalls>>

LastOpen == hist # <<>> /\ hist[Len(hist)].kind = "call"
\* A drain first settles the call a dead server left open (SessionRunner.settleStaleToolCalls). A turn whose owner is
\* gone goes on as itself; a live one's session, taken all the same, begins the new prompt's turn beside it.
Take(s) ==
  LET same == open /\ (IsGone(owner) \/ inbox = 0) IN
  /\ turn' = IF same THEN turn ELSE turn + 1
  /\ inbox' = IF same THEN inbox ELSE inbox - 1
  /\ owner' = s /\ open' = TRUE
  /\ hist' = IF LastOpen THEN Append(hist, [id |-> hist[Len(hist)].id, turn |-> hist[Len(hist)].turn, kind |-> "result"])
                         ELSE hist
  /\ drain' = [drain EXCEPT ![s] = turn'] /\ left' = [left EXCEPT ![s] = MaxCalls] /\ call' = [call EXCEPT ![s] = 0]
Try(s) ==
  /\ proc[s] = "up" /\ wants[s] /\ drain[s] = 0
  /\ IF Atomic
     THEN /\ wants' = [wants EXCEPT ![s] = FALSE] /\ UNCHANGED saw
          /\ IF Owed /\ MayTake(s) THEN Take(s) ELSE UNCHANGED <<Stored, drain, left, call>>
     ELSE \/ ~saw[s] /\ Owed /\ MayTake(s) /\ saw' = [saw EXCEPT ![s] = TRUE]
             /\ UNCHANGED <<Stored, drain, left, call, wants>>
          \/ ~saw[s] /\ ~(Owed /\ MayTake(s)) /\ wants' = [wants EXCEPT ![s] = FALSE]
             /\ UNCHANGED <<Stored, drain, left, call, saw>>
          \/ saw[s] /\ wants' = [wants EXCEPT ![s] = FALSE] /\ saw' = [saw EXCEPT ![s] = FALSE]
             /\ IF Owed THEN Take(s) ELSE UNCHANGED <<Stored, drain, left, call>>
  /\ UNCHANGED <<proc, prompts, stalls>>

Works(s) == proc[s] \in {"up", "leaving"} /\ drain[s] # 0
Call(s) ==
  /\ Works(s) /\ proc[s] = "up" /\ call[s] = 0 /\ left[s] > 0
  /\ hist' = Append(hist, [id |-> Len(hist) + 1, turn |-> drain[s], kind |-> "call"])
  /\ call' = [call EXCEPT ![s] = Len(hist) + 1] /\ left' = [left EXCEPT ![s] = @ - 1]
  /\ UNCHANGED <<proc, owner, open, turn, inbox, drain, wants, saw, prompts, stalls>>
\* A call another drain settled meanwhile keeps that result (SessionMessageUpdater).
Result(s) ==
  /\ Works(s) /\ call[s] # 0
  /\ hist' = IF \E i \in 1..Len(hist) : hist[i].id = call[s] /\ hist[i].kind = "result" THEN hist
             ELSE Append(hist, [id |-> call[s], turn |-> drain[s], kind |-> "result"])
  /\ call' = [call EXCEPT ![s] = 0]
  /\ UNCHANGED <<proc, owner, open, turn, inbox, drain, left, wants, saw, prompts, stalls>>
\* The turn ends and the session is given up, unless input waits: then the owner keeps it and tries again.
End(s) ==
  /\ Works(s) /\ proc[s] = "up" /\ call[s] = 0
  /\ open' = FALSE /\ drain' = [drain EXCEPT ![s] = 0] /\ left' = [left EXCEPT ![s] = 0]
  /\ LET keeps == EndLooks /\ inbox > 0 IN
     /\ owner' = IF keeps THEN s ELSE "none"
     /\ wants' = [wants EXCEPT ![s] = @ \/ keeps]
  /\ UNCHANGED <<proc, turn, inbox, hist, call, saw, prompts, stalls>>

Next ==
  \/ Leave \/ Exit
  \/ \E s \in Servers : \/ Start(s) \/ Stall(s) \/ GoOn(s) \/ Crash(s) \/ RunEnds(s)
                        \/ Prompt(s) \/ Look(s) \/ Try(s) \/ Call(s) \/ Result(s) \/ End(s)
Fair ==
  /\ WF_vars(Exit) /\ WF_vars(Start("next"))
  /\ \A s \in Servers : /\ WF_vars(GoOn(s)) /\ WF_vars(Look(s)) /\ WF_vars(Try(s)) /\ WF_vars(RunEnds(s))
                        /\ WF_vars(Result(s)) /\ WF_vars(End(s))
Spec == Init /\ [][Next]_vars /\ Fair

\* ---- the law ---------------------------------------------------------------------------------------------------
Draining == {s \in Servers : drain[s] # 0}
\* No two servers drain the session at once, and the one that does is the one the store names.
OneDrain == Cardinality(Draining) <= 1
OwnerDrains == \A s \in Draining : owner = s
\* A result directly follows its own call, in its own turn: the history two interleaved turns write breaks this.
Paired == \A i \in 1..Len(hist) :
  hist[i].kind = "result" => i > 1 /\ hist[i - 1] = [hist[i] EXCEPT !.kind = "call"]
\* A prompt starts one turn, whoever takes it.
OneTurnEach == turn + inbox = prompts
\* Work left by an owner that is gone, or held by nobody, gets a live owner.
NoneLeft == (Owed /\ (owner = "none" \/ proc[owner] = "dead")) ~> (~Owed \/ (owner # "none" /\ Alive(owner)))
\* Every prompt is taken in the end, a refused run's too.
Served == (inbox > 0) ~> (inbox = 0)
Settles == open ~> ~open
====================================================================================================
