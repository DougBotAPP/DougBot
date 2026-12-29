(set-logic QF_LIA)
; Coordinates are oriented from the pinned end. Reversing both lists covers the suffix.
; An alignment is a strictly increasing sequence of index pairs.
(declare-const i Int)
(declare-const j Int)
(declare-const p Int)
(declare-const q Int)
(echo "at most one matched pair touches either first position")
(push)
(assert (and (>= i 0) (>= j 0) (< i p) (< j q)))
(assert (not (not (and (or (= i 0) (= j 0)) (or (= p 0) (= q 0))))))
(check-sat)
(pop)

; Removing that pair yields an interior alignment. Conversely prepend the equal pair
; to any optimal interior alignment, so the two bounds coincide.
(declare-const total Int)
(declare-const middle Int)
(declare-const incident Int)
(echo "pinning equal heads changes the maximum number of matches by exactly one")
(push)
(assert (and (>= middle 0) (<= 0 incident) (<= incident 1)))
(assert (and (<= (- total incident) middle) (>= total (+ 1 middle))))
(assert (not (= total (+ middle 1))))
(check-sat)
(pop)

(declare-const n Int)
(declare-const m Int)
(declare-const head Int)
(declare-const tail Int)
(echo "removing both equal ends preserves both edit counts with no overlap")
(push)
(assert (and (>= head 0) (>= tail 0) (>= middle 0) (= total (+ head tail middle)) (<= total n) (<= total m)))
(assert (not (and (<= head (- n tail)) (<= head (- m tail))
  (= (- n total) (- n tail head middle)) (= (- m total) (- m tail head middle)))))
(check-sat)
(pop)

; Induction step on mismatches: exchanging axes swaps the children. The shared
; algorithm minimizes the cost of the remainder, choosing its deletion on ties.
(declare-const down Int)
(declare-const right Int)
(define-fun cost ((x Int) (y Int) (keep Int)) Int (- (+ x y) (* 2 keep)))
(echo "deleting in the transpose selects the original insertion including ties")
(push)
(assert (and (>= down 0) (>= right 0) (< down n) (<= down m) (<= right n) (< right m)))
(assert (not (= (>= right down) (<= (cost (- m 1) n right) (cost m (- n 1) down)))))
(check-sat)
(pop)

; Paragraph encoding: -1 denotes the empty string, 0.. denote distinct nonempty strings.
; A prefixed word is represented by its identifier plus one, the unprefixed empty by -1.
(echo "paragraph markers preserve positions and exclude only empty anchors")
(push)
(assert (and (>= i -1) (>= j -1)))
(assert (not (= (= (ite (= i -1) -1 (+ i 1)) (+ j 1)) (and (>= i 0) (= i j)))))
(check-sat)
(pop)

; A marked region begins at p in the current text and occupies n code units.
; A later restoration at q replaces m units with i. Lengths count UTF-16 units.
(echo "undoing a disjoint later detail leaves the earlier range in bounds")
(push)
(assert (and (>= p 0) (>= n 0) (>= m 0) (>= i 0) (<= (+ p n) q) (<= (+ q m) total)))
(assert (not (and (<= (+ p n) q) (<= (+ p n) (+ (- total m) i)))))
(check-sat)
(pop)

(echo "trimming shared whitespace preserves replacement length delta and end before the suffix")
(push)
(assert (and (>= head 0) (>= tail 0) (<= (+ head tail) n) (<= (+ head tail) m) (>= p 0)))
(assert (not (and (= (+ p head (- n head tail)) (- (+ p n) tail))
  (= (- (- m head tail) (- n head tail)) (- m n)))))
(check-sat)
(pop)

; Each position belongs to exactly one list. A replacement mask uses ceil(m / 32)
; words. Summing this local bound gives at most m words for all cached masks.
(echo "replacing a frequent list never increases the count of stored numeric slots")
(push)
(assert (and (> m 0) (= n (div (+ m 31) 32)) (<= n i) (<= i m) (>= total i)))
(assert (not (and (> n 0) (<= (+ (- total i) n) total) (<= m (* 32 n)) (< (* 32 (- n 1)) m))))
(check-sat)
(pop)
