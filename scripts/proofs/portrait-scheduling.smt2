; brand/bot-budget.ts. seq values are unique nonnegative mount indices.
; A larger tier value wins a tie (glass=2, flat=1, still=0).
(declare-const p Int)
(declare-const q Int)
(declare-const r Int)
(declare-const x Int)
(declare-const y Int)
(declare-const z Int)
(declare-const i Int)
(declare-const j Int)
(declare-const k Int)
(define-fun ahead ((a Int)(b Int)(c Int)(d Int)(e Int)(f Int)) Bool
  (or (> a d) (and (= a d) (or (> b e) (and (= b e) (< c f))))))

(echo "distinct registration order breaks all ranking ties")
(push)
(assert (distinct i j))
(assert (not (xor (ahead p x i q y j) (ahead q y j p x i))))
(check-sat)
(pop)

(echo "priority then existing tier then mount order is transitive")
(push)
(assert (and (ahead p x i q y j) (ahead q y j r z k)))
(assert (not (ahead p x i r z k)))
(check-sat)
(pop)

(echo "only a tier advantage can place a later equal priority mount ahead")
(push)
(assert (and (ahead p x i q y j) (= p q) (< j i)))
(assert (<= x y))
(check-sat)
(pop)

; The sequence order of two entries may change within a tier. What
; cannot change is the ordering between different assigned tiers.
(declare-const first Int)
(declare-const second Int)
(declare-const glass Int)
(declare-const alive Int)
(define-fun tier ((rank Int)) Int (ite (< rank glass) 2 (ite (< rank alive) 1 0)))
(echo "a second pass cannot invert two different newly assigned tiers")
(push)
(assert (and (<= 0 first) (< first second) (<= 0 glass alive)))
(assert (and (ahead p x i q y j) (distinct (tier first) (tier second))))
(assert (ahead q (tier second) j p (tier first) i))
(check-sat)
(pop)

(echo "a newly joined still face cannot displace an equally busy glass face")
(push)
(assert (and (<= q p) (> j i)))
(assert (ahead q 0 j p 2 i))
(check-sat)
(pop)

; Owners of a key are registration identities, never recycled while
; referenced. Removing an old handle must not change a later owner.
(declare-const owners (Array Int Int))
(define-fun stop ((m (Array Int Int)) (id Int)) (Array Int Int)
  (ite (= (select m k) id) (store m k (- 1)) m))
(echo "replacement survives even a repeated stale stop")
(push)
(assert (and (>= i 0) (>= j 0) (distinct i j)))
(assert (distinct (stop (stop (store owners k j) i) i) (store owners k j)))
(check-sat)
(pop)

; Visible membership implies registration. Updates remove any old
; registration and add the new one with its requested visibility.
(declare-const total Int)
(declare-const shown Int)
(declare-const old Int)
(declare-const was Int)
(declare-const added Int)
(define-fun mounted () Int (+ (- total old) 1))
(define-fun visible () Int (+ (- shown was) added))
(echo "the offscreen count is nonnegative and changes only for hidden registrations")
(push)
(assert (and (<= 0 was old 1) (<= 0 added 1) (<= was shown) (<= (- old was) (- total shown))))
(assert (or (< (- mounted visible) 0)
  (distinct (- mounted visible) (+ (- total shown) (- was old) (- 1 added)))))
(check-sat)
(pop)

; BotVivo.tsx. At a frame boundary one FIFO ticket is removed. The
; continuation is requested before that ticket can enqueue another.
(declare-const pending Int)
(declare-const extra Int)
(define-fun scheduled () Int
  (+ (ite (> pending 1) 1 0) (ite (and (= pending 1) (> extra 0)) 1 0)))
(echo "reentrant mounts leave one future frame exactly when work remains")
(push)
(assert (and (> pending 0) (>= extra 0)))
(assert (distinct scheduled (ite (> (+ (- pending 1) extra) 0) 1 0)))
(check-sat)
(pop)

; A release only runs after two animation frames. A newer switch owns
; a different release token even when the chosen color repeats.
(define-fun release ((owner Int) (token Int)) Int (ite (= owner token) (- 1) owner))
(echo "old releases cannot unlock a later theme switch before its own frame")
(push)
(assert (and (distinct i j k) (<= 0 i) (<= 0 j) (<= 0 k)))
(assert (distinct (release (release k i) j) k))
(check-sat)
(pop)

; A cached drawing is placed in CSS percentages relative to its own
; width. In real arithmetic the same offsets scale with the new box.
(declare-const px Real)
(declare-const width Real)
(declare-const offset Real)
(declare-const extent Real)
(define-fun fit ((v Real)) Real (* (/ (* 100.0 (/ v px)) 100.0) width))
(echo "a cached image centered on its original box remains centered when resized")
(push)
(assert (and (> px 0) (> width 0) (> extent 0) (= (+ (* 2 offset) extent) px)))
(assert (distinct (+ (* 2 (fit offset)) (fit extent)) width))
(check-sat)
(pop)
