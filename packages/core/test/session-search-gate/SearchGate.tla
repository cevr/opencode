---------------------------- MODULE SearchGate ----------------------------
\* The session search index while a plugin withholds text (src/session/search-gate.ts): decisions made outside the
\* write transaction, against live writes, a rule change in the middle of a rebuild, searches and a crash.
\* A decision takes a queue entry, asks the plugin with no lock held, then commits only when the queue entry and the
\* index's epoch are still the ones it took. CheckEntry and CheckEpoch each turn one of those two checks off.
\* An entry's classes are part of its decision, so a rule that moves text to another class is another rule here, and the
\* classes and sessions a search names are its input, not state: it reads fewer of the same entries. One call that decides many
\* messages is as many decisions, each committed on its own entry's check.
EXTENDS Naturals

CONSTANTS Messages, MaxWrites, MaxRules, CheckEntry, CheckEpoch

VARIABLES
  content,  \* message -> version of its stored text
  live,     \* the version of the rule the plugin in this process answers with
  rule,     \* the rule version the index remembers
  epoch,    \* how often the index was started over
  unbuilt,  \* messages the rebuild has not reached
  queue,    \* message -> id of its queue entry, 0 for none
  next,     \* the next queue id; starts again with the index, as a dropped table's row ids do
  index,    \* message -> what its entry was decided from, or None
  job       \* a decision in flight, or None

vars == <<content, live, rule, epoch, unbuilt, queue, next, index, job>>
None == [content |-> 0, rule |-> 0]
NoJob == [message |-> "none", id |-> 0, epoch |-> 0, content |-> 0, rule |-> 0]
RECURSIVE Sum(_)
Sum(S) == IF S = {} THEN 0 ELSE LET m == CHOOSE m \in S : TRUE IN content[m] + Sum(S \ {m})

\* An index from before this change: complete, under no rule (version 1 stands for "none").
Init ==
  /\ content = [m \in Messages |-> 1]
  /\ live = 1 /\ rule = 1 /\ epoch = 0
  /\ unbuilt = {} /\ queue = [m \in Messages |-> 0] /\ next = 1
  /\ index = [m \in Messages |-> [content |-> 1, rule |-> 1]]
  /\ job = NoJob

\* A live write's trigger: the entry goes and the message is queued, in the write's own transaction.
Write(m) ==
  /\ Sum(Messages) < MaxWrites + 2
  /\ content' = [content EXCEPT ![m] = @ + 1]
  /\ index' = [index EXCEPT ![m] = None]
  /\ queue' = [queue EXCEPT ![m] = next] /\ next' = next + 1
  /\ UNCHANGED <<live, rule, epoch, unbuilt, job>>

Register == live < MaxRules /\ live' = live + 1 /\ UNCHANGED <<content, rule, epoch, unbuilt, queue, next, index, job>>

\* One transaction: every entry goes, the new rule is remembered, the build starts over.
StartOver ==
  /\ rule # live
  /\ rule' = live /\ epoch' = epoch + 1
  /\ index' = [m \in Messages |-> None] /\ queue' = [m \in Messages |-> 0] /\ next' = 1
  /\ unbuilt' = Messages
  /\ UNCHANGED <<content, live, job>>

Build(m) ==
  /\ m \in unbuilt
  /\ unbuilt' = unbuilt \ {m}
  /\ index' = [index EXCEPT ![m] = None]
  /\ queue' = [queue EXCEPT ![m] = next] /\ next' = next + 1
  /\ UNCHANGED <<content, live, rule, epoch, job>>

Take(m) ==
  /\ job = NoJob /\ queue[m] # 0 /\ live = rule
  /\ job' = [message |-> m, id |-> queue[m], epoch |-> epoch, content |-> content[m], rule |-> live]
  /\ UNCHANGED <<content, live, rule, epoch, unbuilt, queue, next, index>>

Commit ==
  /\ job # NoJob
  /\ LET m == job.message
         fresh == (CheckEntry => queue[m] = job.id) /\ (CheckEpoch => epoch = job.epoch)
     IN IF fresh
        THEN index' = [index EXCEPT ![m] = [content |-> job.content, rule |-> job.rule]] /\ queue' = [queue EXCEPT ![m] = 0]
        ELSE UNCHANGED <<index, queue>>
  /\ job' = NoJob
  /\ UNCHANGED <<content, live, rule, epoch, unbuilt, next>>

Crash == job # NoJob /\ job' = NoJob /\ UNCHANGED <<content, live, rule, epoch, unbuilt, queue, next, index>>

Next == (\E m \in Messages : Write(m) \/ Build(m) \/ Take(m)) \/ Register \/ StartOver \/ Commit \/ Crash
Fair ==
  /\ WF_vars(StartOver) /\ SF_vars(Commit)
  /\ \A m \in Messages : WF_vars(Build(m)) /\ SF_vars(Take(m))
Spec == Init /\ [][Next]_vars /\ Fair

\* What a search reads: nothing while the plugin's rule is not the index's, else every entry.
Open == live = rule
\* No entry was decided from other text than the message holds, or under another rule than the index remembers.
NothingStale == \A m \in Messages : index[m] # None => index[m] = [content |-> content[m], rule |-> rule]
\* So a search never reads an entry the live rule did not decide.
SearchReadsTheRule == Open => \A m \in Messages : index[m] # None => index[m].rule = live
\* A message with no entry is still to come, which is what a search answers as "partial".
MissingIsPartial == \A m \in Messages : index[m] = None => m \in unbuilt \/ queue[m] # 0
\* In the end every message is indexed, whatever was written or crashed on the way.
Settles == <>[](\A m \in Messages : index[m] # None)
=============================================================================
