(set-logic QF_LIA)
; Local obligations for the increasing-subsequence search. The loop maintains
; that all earlier tails are smaller than x and all later tails at least x.
(declare-const lo Int)
(declare-const hi Int)
(declare-const n Int)
(declare-const m Int)
(declare-const x Int)
(declare-const y Int)
(declare-const z Int)
(define-fun mid () Int (div (+ lo hi) 2))
(echo "the lower bound search strictly shrinks on either branch")
(push)
(assert (and (<= 0 lo) (< lo hi) (<= hi n) (<= n 2147483647)))
(assert (not (and (< (+ lo hi) 4294967296) (<= lo mid) (< mid hi)
  (< (- hi (+ mid 1)) (- hi lo)) (< (- mid lo) (- hi lo)))))
(check-sat)
(pop)

(echo "replacing the first tail at least x preserves both strict neighbors")
(push)
; lo and hi denote neighboring column values and y the replaced value.
(assert (and (< lo x) (<= x y) (< y hi)))
(assert (not (and (< lo x) (< x hi) (<= x y))))
(check-sat)
(pop)

(echo "within one row an earlier processed column cannot be a strict predecessor")
(push)
; n is the last column. A bit at index y addresses n-y.
(assert (and (<= 0 x) (< x y) (<= y n)))
(assert (not (> (- n x) (- n y))))
(check-sat)
(pop)

(echo "a complete sparse pass visits at most the two remaining lengths in matches")
(push)
; lo is the common prefix, x matches processed, y the next row's list length.
(assert (and (<= 0 lo) (<= lo n) (<= lo m) (>= x 0) (>= y 0)))
(assert (>= (- (+ n m) (* 2 lo) x y) 0))
(assert (not (<= (+ x y) (+ (- n lo) (- m lo)))))
(check-sat)
(pop)

(echo "the number of steps minus each original length counts the opposite edit")
(push)
; x keeps, y deletions, z insertions.
(assert (and (>= x 0) (>= y 0) (>= z 0) (= n (+ x y)) (= m (+ x z))))
(assert (not (and (= (- (+ x y z) n) z) (= (- (+ x y z) m) y))))
(check-sat)
(pop)

; Partition of a batch by status. A failed operation unrelated to a conflict
; can neither hide that operation nor select the agent conflict message.
(declare-const agent Bool)
(declare-const otherAgent Bool)
(declare-const first Bool)
(define-fun a () Int (ite first 409 403))
(define-fun b () Int (ite first 403 409))
(echo "both orders of a mixed batch select the unrelated failure and only the stale row's kind")
(push)
(assert (not (and (= (ite (= a 409) b a) 403)
  (= (or (and (= a 409) (ite first agent otherAgent))
         (and (= b 409) (ite first otherAgent agent))) agent))))
(check-sat)
(pop)

(define-fun rankAfterRemoval ((rank Int) (removed Int)) Int
  (ite (< rank removed) rank (- rank 1)))
(echo "deselecting any chosen row preserves the order and bounds of every surviving pair")
(push)
; x and y are zero-based positions among n chosen rows in original card order.
; Filtering out the row at z changes only positions strictly after z.
(assert (and (<= 0 x) (< x y) (< y n) (<= 0 z) (< z n) (distinct x y z)))
(assert (not (and (<= 0 (rankAfterRemoval x z))
  (< (rankAfterRemoval x z) (rankAfterRemoval y z))
  (< (rankAfterRemoval y z) (- n 1)))))
(check-sat)
(pop)

(define-fun latest ((u Int) (v Int)) Int (ite (> u v) u v))
(echo "a fold over the latest decision is independent of grouping and order")
(push)
(assert (not (and (= (latest x y) (latest y x))
  (= (latest (latest x y) z) (latest x (latest y z))))))
(check-sat)
(pop)

; Each draft slot keeps the first hit. -1 denotes no hit and 0 an empty normalized key.
(define-fun save ((prev Int) (row Int) (key Int) (wanted Int) (roleMatch Bool)) Int
  (ite (and (= prev (- 1)) (or (and (> key 0) (= key wanted)) roleMatch)) row prev))
(echo "an empty normalized name alone never selects a draft")
(push)
(assert (>= x 0))
(assert (not (= (save (- 1) x 0 0 false) (- 1))))
(check-sat)
(pop)

(echo "a later matching name cannot displace an earlier matching role")
(push)
(assert (and (>= x 0) (> y x) (> z 0)))
(assert (not (= (save (save (- 1) x 0 z true) y z z false) x)))
(check-sat)
(pop)
