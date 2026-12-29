; The same relation for both walks, over any number of runs. A step
; follows an eligible request, not a heads-up or an edge returning to
; the seed. A sender with a valid report is terminal. Reads use a fixed
; graph for the duration of both walks (no intervening writes).
(set-logic AUFLIA)
(declare-fun edge (Int Int) Bool)
(declare-const seed Int)
(declare-const v Int)
(declare-const u Int)
(declare-fun expanded (Int) Bool)
(declare-fun wave (Int) Bool)
(declare-fun bfs (Int) Bool)
; Before layer k, expanded is the cumulative set through k-1.
; wave is SQL's exact layer, bfs the reference's first visits at k.
(define-fun seen ((x Int)) Bool (or (expanded x) (wave x)))
(define-fun sqlNext ((y Int)) Bool (exists ((x Int)) (and (wave x) (edge x y))))
(define-fun bfsNext ((y Int)) Bool
  (and (not (seen y)) (exists ((x Int)) (and (bfs x) (edge x y)))))
(define-fun nextSeen ((x Int)) Bool (or (seen x) (sqlNext x)))

(echo "The singleton seed and empty history satisfy the frontier invariant")
(push)
(assert (forall ((x Int)) (and (not (expanded x)) (= (wave x) (= x seed)) (= (bfs x) (= x seed)))))
(assert (or (distinct (bfs v) (and (wave v) (not (expanded v))))
            (and (expanded u) (edge u v) (not (seen v)))))
(check-sat)
(pop)

; Induction hypotheses. The reference omits exactly the previously
; expanded nodes. All their successors have been seen by this layer.
(assert (forall ((x Int)) (= (bfs x) (and (wave x) (not (expanded x))))))
(assert (forall ((x Int) (y Int)) (=> (and (expanded x) (edge x y)) (seen y))))

(echo "Both walks have seen the same nodes through the current layer")
(push)
(assert (distinct (seen v) (or (expanded v) (bfs v))))
(check-sat)
(pop)
(echo "A successor first reached by SQL is also a first visit in the reference")
(push)
(assert (and (sqlNext v) (not (seen v))))
(assert (not (bfsNext v)))
(check-sat)
(pop)
(echo "Every new reference visit occurs in the next SQL layer and was unseen")
(push)
(assert (bfsNext v))
(assert (not (and (sqlNext v) (not (seen v)))))
(check-sat)
(pop)
(echo "All successors of the enlarged expanded set have been seen after the step")
(push)
(assert (and (seen u) (edge u v)))
(assert (not (nextSeen v)))
(check-sat)
(pop)
(echo "The cumulative sets agree after the step, even if the reference frontier has emptied")
(push)
(assert (distinct (nextSeen v) (or (seen v) (bfsNext v))))
(check-sat)
(pop)
