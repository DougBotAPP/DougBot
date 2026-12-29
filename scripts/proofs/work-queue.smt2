; ADR 0121. Fix a workspace and snapshot. Iterate in (created_at,id) order.
; Count only unlocked queued rows whose newest run is active. Original
; capacities include existing live rows and may already be exceeded.
(declare-const agentFree Int)
(declare-const orgFree Int)
(declare-const preceding Int) ; eligible rows of this agent before this one
(declare-const ranked Int) ; rows passing per-agent rank before this one
(declare-const eligible Bool)
(declare-const taken Int) ; accepted by the scalar loop
(declare-const used Int) ; accepted by the loop for this agent
(define-fun inc ((b Bool)) Int (ite b 1 0))
(define-fun clamp ((x Int) (cap Int)) Int (ite (<= cap 0) 0 (ite (< x cap) x cap)))
(define-fun fits () Bool (and eligible (<= (+ preceding 1) agentFree)))
(define-fun chosen () Bool (and fits (< ranked orgFree)))
(define-fun accept () Bool (and eligible (< used agentFree) (< taken orgFree)))
; Once the workspace is full its agent counters no longer affect decisions.
(define-fun prefix ((p Int) (q Int) (u Int) (t Int)) Bool
  (and (>= p 0) (>= q 0) (= t (clamp q orgFree))
    (=> (< t orgFree) (= u (clamp p agentFree)))))

(echo "empty queue agrees for all capacities including negative space")
(push)
(assert (not (prefix 0 0 0 0)))
(check-sat)
(pop)

(echo "the SQL window and LIMIT select exactly the next scalar decision")
(push)
(assert (prefix preceding ranked used taken))
(assert (not (= chosen accept)))
(check-sat)
(pop)

(echo "extending the queue by one row preserves both prefix counters")
(push)
(assert (prefix preceding ranked used taken))
(assert (not (prefix (+ preceding (inc eligible)) (+ ranked (inc fits))
                     (+ used (inc accept)) (+ taken (inc accept)))))
(check-sat)
(pop)

(echo "a different agent keeps its counter when the global prefix advances")
(push)
(assert (prefix preceding ranked used taken))
(assert (not (prefix preceding (+ ranked (inc fits)) used (+ taken (inc chosen)))))
(check-sat)
(pop)

(echo "an admission never exceeds either cap")
(push)
(assert (prefix preceding ranked used taken))
(assert chosen)
(assert (or (> (+ used 1) agentFree) (> (+ taken 1) orgFree)))
(check-sat)
(pop)

(echo "locked or terminal rows neither take a slot nor advance either rank")
(push)
(assert (not eligible))
(assert (or chosen accept (> (inc eligible) 0) (> (inc fits) 0)))
(check-sat)
(pop)

; Timestamps and UUIDs represented by integers in database order.
(define-fun later ((t Int) (i Int) (s Int) (j Int)) Bool
  (or (> t s) (and (= t s) (> i j))))
(declare-const t1 Int)
(declare-const t2 Int)
(declare-const thirdTime Int)
(declare-const i1 Int)
(declare-const i2 Int)
(declare-const i3 Int)
(echo "two distinct attempts have exactly one newest including tied times")
(push)
(assert (distinct i1 i2))
(assert (not (xor (later t1 i1 t2 i2) (later t2 i2 t1 i1))))
(check-sat)
(pop)

(echo "the newest attempt dominates each predecessor of its predecessor")
(push)
(assert (and (later thirdTime i3 t2 i2) (later t2 i2 t1 i1)))
(assert (not (later thirdTime i3 t1 i1)))
(check-sat)
(pop)

; The lock establishes the snapshot used for the ownership check.
(declare-const owner Int)
(declare-const open Bool)
(define-fun close ((i Int)) Bool (and open (= i owner)))
(echo "a committed continuation excludes a stale finish after the lock")
(push)
(assert (and (= owner i2) (distinct i1 i2)))
(assert (close i1))
(check-sat)
(pop)

(declare-const work Int)
(declare-const report Int)
(declare-const failed Bool)
(declare-const canceled Bool)
(declare-const saysFailed Bool)
(define-fun showFailure () Bool
  (and (not canceled) (or failed (and (= report work) saysFailed))))
(echo "a report belonging to another work cannot change the terminal outcome")
(push)
(assert (distinct report work))
(assert (not (= showFailure (and (not canceled) failed))))
(check-sat)
(pop)
