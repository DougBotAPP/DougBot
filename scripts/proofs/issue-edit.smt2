; Transaction model of startedWork(thread=true). The first successful
; UPDATE ... WHERE issue_id IS NULL serializes competing claims on the run.
; Zero is an unclaimed run. Eligibility includes assignment and open status.
(set-logic QF_AUFLIA)
(declare-const owner Int)
(declare-const a Int)
(declare-const b Int)
(declare-const eligibleA Bool)
(declare-const eligibleB Bool)
(declare-const todoA Bool)
(declare-const todoB Bool)
(assert (and (>= owner 0) (> a 0) (> b 0)))
(define-fun claim ((prior Int) (task Int) (eligible Bool)) Int
  (ite (and eligible (= prior 0)) task prior))
(define-fun first () Int (claim owner a eligibleA))
(define-fun last () Int (claim first b eligibleB))
(define-fun startA () Bool (and todoA (distinct first owner)))
(define-fun startB () Bool (and todoB (distinct last first)))

(echo "Only the final linked task can have started, including repeated attempts")
(push)
(assert (or (and startA (distinct a last)) (and startB (distinct b last)) (and startA startB)))
(check-sat)
(pop)

(echo "Every existing claim is preserved and cannot start another task")
(push)
(assert (> owner 0))
(assert (or (distinct last owner) startA startB))
(check-sat)
(pop)

(echo "A rejected first attempt leaves the next eligible task free to start")
(push)
(assert (and (= owner 0) (not eligibleA) eligibleB todoB))
(assert (not (and (= last b) startB)))
(check-sat)
(pop)

; Criteria are indexed by stable ID. A lock makes the input to each write the
; previous committed list. The model covers kept IDs and their check bits.
(declare-const checks (Array Int Bool))
(declare-const x Bool)
(declare-const y Bool)
(define-fun ab () (Array Int Bool) (store (store checks a x) b y))
(define-fun ba () (Array Int Bool) (store (store checks b y) a x))
(echo "Two edits to different criteria commute")
(push)
(assert (distinct a b))
(assert (distinct ab ba))
(check-sat)
(pop)

; Pointwise specification for a receipt that marks a set of criteria done.
; The receipt contains precisely the changes. Later edits outside it are free.
(declare-const i Int)
(declare-const requested (Array Int Bool))
(declare-const later (Array Int Bool))
(define-fun initial () Bool (select checks i))
(define-fun checked () Bool (or initial (select requested i)))
(define-fun touched () Bool (distinct initial checked))
(define-fun current () Bool (select later i))
(define-fun restored () Bool (ite touched initial current))
(define-fun redone () Bool (ite touched checked restored))

(echo "Undo restores changed bits and preserves independent later edits")
(push)
(assert (=> touched (= current checked)))
(assert (distinct restored (ite (distinct checked current) current initial)))
(check-sat)
(pop)

(echo "For every bit of an accepted receipt redo after undo restores the entire current state")
(push)
(assert (=> touched (= current checked)))
(assert (distinct redone current))
(check-sat)
(pop)
