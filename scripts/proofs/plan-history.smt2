; Plan usage in one database snapshot. Positive integer identities represent
; UUIDs. Zero denotes a terminal sign-in for an account or no machine on a
; legacy row. The terminal alias is scoped to the target computer and CLI.
(set-logic QF_LIA)
(declare-const target Int)
(declare-const alias Int)
(declare-const raw Int)
(declare-const machine Int)
(declare-const computer Int)
(declare-const sameCli Bool)
(declare-const sameOrg Bool)
(declare-const plan Bool)
(declare-const hasAgent Bool)
(declare-const modelCall Bool)
(declare-const inPeriod Bool)
(assert (and (>= target 0) (>= alias 0) (>= raw 0) (>= machine 0) (> computer 0)))
(define-fun eligible () Bool (and sameOrg inPeriod plan hasAgent modelCall))
(define-fun key ((account Int)) Int (ite (= account 0) alias account))
(define-fun member () Bool
 (and eligible (= machine computer) sameCli (= (key raw) target)))
(define-fun byId () Bool (and (> target 0) (= raw target)))
(define-fun viaTerminal () Bool (and (= raw 0) (= alias target)))
(define-fun scope () Bool
 (and eligible (= machine computer) sameCli (or byId viaTerminal)))

(echo "single account SQL matches filtering canonical keys after aggregation")
(push)
(assert (distinct member scope))
(check-sat)
(pop)

(echo "the partial index covers every row for a current account")
(push)
(assert member)
(assert (= machine 0))
(check-sat)
(pop)

(echo "terminal alias cannot move a row from a different machine or CLI")
(push)
(assert (or (distinct machine computer) (not sameCli)))
(assert (and (= raw 0) scope))
(check-sat)
(pop)

; Any batch that includes this target must include its nonzero ID and
; request null rows if the computer maps the terminal to the target.
(declare-const idRequested Bool)
(declare-const nullRequested Bool)
(define-fun prefilter () Bool
 (and eligible (ite (= raw 0) nullRequested idRequested)))
(echo "a batch cannot discard a contributing row before grouping by canonical key")
(push)
(assert (=> (and (> target 0) (= target raw)) idRequested))
(assert (=> (= target alias) nullRequested))
(assert (distinct (and prefilter member) member))
(check-sat)
(pop)

; Integer UTC milliseconds. Clamp to 32 days outside the hourly bucket test.
(declare-const first Int)
(declare-const other Int)
(declare-const row Int)
(declare-const cutoff Int)
(define-fun hour ((t Int)) Int (div t 3600000))
(define-fun lower ((t Int)) Int (* (hour t) 3600000))
(define-fun included ((earliest Int)) Bool
 (and (>= row cutoff) (>= row (lower earliest)) (>= (hour row) (hour first))))
(echo "earliest aggregate query includes the complete first hour even before the epoch")
(push)
(assert (distinct (>= row (lower first)) (>= (hour row) (hour first))))
(check-sat)
(pop)

(echo "a longer sibling window cannot change who contributes to this window")
(push)
(assert (<= other first))
(assert (distinct (included first) (included other)))
(check-sat)
(pop)

(echo "a row before the safety cutoff never contributes through a partial first hour")
(push)
(assert (< row cutoff))
(assert (included first))
(check-sat)
(pop)

; The table's (org, agent) foreign key makes a non-null agent unique
; within a workspace. Starting from active agents preserves zero spend.
(declare-const wanted Int)
(declare-const agent Int)
(declare-const payer Int)
(declare-const cost Int)
(declare-const active Bool)
(declare-const ownCall Bool)
(define-fun billed () Bool (and sameOrg inPeriod modelCall ownCall))
(echo "restricting the left side to the requested active agent preserves every budget contribution")
(push)
(assert (distinct
  (ite (and (= wanted agent) active billed (= agent payer)) cost 0)
  (ite (and active (= wanted agent)) (ite (and billed (= wanted payer)) cost 0) 0)))
(check-sat)
(pop)

; Interrupted index construction leaves the version unrecorded.
; Under the migration lock the next successful build must converge.
(define-fun repair ((state Int)) Int (ite (= state 1) 0 state))
(define-fun build ((state Int)) Int (ite (= state 0) 2 state))
(declare-const state Int)
(echo "retry converges from an absent, invalid or valid concurrent index")
(push)
(assert (and (>= state 0) (<= state 2)))
(assert (distinct (build (repair state)) 2))
(check-sat)
(pop)

; The candidate index uses one UUID namespace, although the two tables do not.
(define-fun stored () Int (ite (= raw 0) machine raw))
(define-fun candidate () Bool
 (and (> machine 0) (or (and (> target 0) (= stored target)) (and (= alias target) (= stored computer)))))
(echo "all exact members pass the combined UUID index including aliases and collisions")
(push)
(assert (distinct member (and candidate scope)))
(check-sat)
(pop)

(echo "a colliding computer ID alone admits a terminal of the wrong account")
(push)
(assert (and eligible sameCli (= machine computer) (= target computer) (= raw 0) (= alias 0)))
(assert (not (and candidate (not member))))
(check-sat)
(pop)

(echo "the UTC day index cannot drop an instant after an exact microsecond cutoff")
(push)
(assert (>= row cutoff))
(assert (< (div row 86400000000) (div cutoff 86400000000)))
(check-sat)
(pop)

; A single arbitrary contribution to a visible cap bucket. Inactive
; workspace and agent caps consume no bucket. Agent zero is unassigned.
(declare-const workspaceLimit Bool)
(declare-const agentLimit Bool)
(define-fun agentActive () Bool (and (> wanted 0) agentLimit))
(define-fun workspaceContribution () Int (ite (and sameOrg inPeriod modelCall workspaceLimit) cost 0))
(define-fun agentContribution () Int (ite (and sameOrg inPeriod modelCall agentActive (= wanted agent)) cost 0))
(define-fun readRow () Bool (or workspaceLimit (and agentActive (= wanted agent))))
(echo "the scoped ledger preserves every visible workspace and agent cap contribution")
(push)
(assert (or (distinct workspaceContribution (ite readRow workspaceContribution 0))
            (distinct agentContribution (ite readRow agentContribution 0))))
(check-sat)
(pop)

(declare-const incoming Int)
(declare-const outgoing Int)
(echo "all pairs of nonnegative int4 counters fit in a widened sum")
(push)
(assert (and (<= 0 incoming 2147483647) (<= 0 outgoing 2147483647)))
(assert (not (<= 0 (+ incoming outgoing) 9223372036854775807)))
(check-sat)
(pop)

(echo "millisecond order with the microsecond remainder recovers timestamp order")
(push)
(assert (distinct (< first other)
 (or (< (div first 1000) (div other 1000))
     (and (= (div first 1000) (div other 1000)) (< (mod first 1000) (mod other 1000))))))
(check-sat)
(pop)
