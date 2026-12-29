(set-logic QF_LIA)
; Local arithmetic obligations for diffLines, mergeLines and diffBlocks.
; n and m count remaining lines. d and r count deletions and insertions.
(declare-const n Int)
(declare-const m Int)
(declare-const d Int)
(declare-const r Int)
(declare-const k Int)
(define-fun cost ((kept Int)) Int (- (+ n m) (* 2 kept)))

(echo "a complete script pays exactly for the lines not paired")
(push)
(assert (and (>= k 0) (>= d 0) (>= r 0) (= n (+ k d)) (= m (+ k r))))
(assert (not (= (+ d r) (cost k))))
(check-sat)
(pop)

(echo "after matching all eligible old lines, dropping any of them cannot tie")
(push)
; k is the number of eligible lines. At most k-1 can be paired after dropping one.
(assert (and (<= k n) (<= k m) (>= d 0) (< d k)))
(assert (not (>= (cost d) (+ 2 (cost k)))))
(check-sat)
(pop)

(echo "on a mismatch maximizing the child LCS breaks ties exactly like minimizing edit distance")
(push)
; d and r here denote optimal retained counts of the down and right children.
(assert (and (>= d 0) (>= r 0) (< d n) (<= d m) (<= r n) (< r m)))
(assert (not (= (>= d r) (<= (+ 1 (- (+ (- n 1) m) (* 2 d))) (+ 1 (- (+ n (- m 1)) (* 2 r)))))))
(check-sat)
(pop)

(echo "sorted half-open spans conflict exactly on shared starts or an overrun")
(push)
; [n,m) followed by [d,r). Empty spans are insertions.
(assert (and (<= 0 n) (<= n m) (<= n d) (<= d r)))
(assert (not (= (or (= n d) (< d m))
  (or (and (< n r) (< d m) (< n m) (< d r)) (= n d)
      (and (= d r) (< n d) (< d m)) (and (= n m) (< d n) (< n r))))))
(check-sat)
(pop)

(echo "one cursor suffices after a disjoint prefix")
(push)
; [n,m) is any earlier span. [d,r) is the last span and k starts the next.
(assert (and (<= n m) (<= m d) (< n d) (<= d r) (<= r k) (< d k)))
(assert (not (and (< n k) (<= m k))))
(check-sat)
(pop)

(echo "a fold hides a positive count and partitions the unchanged run")
(push)
(assert (and (>= d 0) (>= r 0) (> n (+ d r)) (= k (- n d r))))
(assert (not (and (> k 0) (< d (- n r)) (= n (+ d k r)))))
(check-sat)
(pop)

(echo "the midpoint splits every non-leaf block into two smaller nonempty intervals")
(push)
(assert (and (>= n 0) (> (- m n) 128)))
(assert (not (and (< n (div (+ n m) 2)) (< (div (+ n m) 2) m))))
(check-sat)
(pop)

; One column of the packed recurrence. Let the LCS length at the diagonal be zero
; by translation. The lower neighbor has length old, the right neighbor has length
; right. Both increments are bits. Demand is the incoming shifted old bit plus borrow.
(declare-const equal Bool)
(declare-const old Int)
(declare-const right Int)
(assert (and (<= 0 old) (<= old 1) (<= 0 right) (<= right 1)))
(define-fun x () Int (ite (or equal (= old 1)) 1 0))
(define-fun demand () Int (- 1 right))
(define-fun borrowed () Int (ite (< x demand) 1 0))
(define-fun horizontal () Int (ite (and (= x 1) (= (mod (- x demand) 2) 0)) 1 0))
(define-fun vertical () Int (ite (= (+ old borrowed) 0) 1 0))
(define-fun optimal () Int (ite equal 1 (ite (>= old right) old right)))

(echo "the bitwise row update is the scalar LCS recurrence on both axes")
(push)
(assert (not (and (= (+ right horizontal) optimal) (= (+ old vertical) optimal))))
(check-sat)
(pop)

(echo "a shifted bit and outgoing borrow never collide and carry the next demand")
(push)
(assert (not (and (<= (+ old borrowed) 1) (= (+ old borrowed) (- 1 vertical)))))
(check-sat)
(pop)

(echo "vertical selects insertion only when deleting would lose a match")
(push)
(assert (not equal))
(assert (not (= (= vertical 1) (> right old))))
(check-sat)
(pop)
