; One snapshot, one machine and CLI. Rows arrive in nondecreasing
; (rank nulls last, creation instant, id) order. Positive positions are
; unique row identities. Zero is no row. For user identities zero denotes
; null and every text id, including the empty string, has a positive code.
(set-logic QF_LIA)
(declare-const owner Int)
(declare-const creator Int)
(declare-const member Bool)
(declare-const active Bool)
(declare-const queued Bool)
(declare-const shared Bool)
(declare-const here Bool)
(declare-const pos Int)
(assert (and (>= owner 0) (>= creator 0) (> pos 0)))
(define-fun eligible () Bool (and here member (> creator 0) active queued))
(define-fun personal () Bool (and eligible (= creator owner)))
(define-fun publicRow () Bool (and eligible shared))
(define-fun keep ((first Int) (matches Bool)) Int
 (ite (and (= first 0) matches) pos first))
(define-fun pick ((mine Int) (anyone Int)) Int (ite (> mine 0) mine anyone))
; Independent reference fold: an earlier match wins except when today's
; first personal row displaces a workspace row.
(define-fun advance ((winner Int) (isMine Bool)) Int
 (ite (and (not isMine) (or personal (and publicRow (= winner 0)))) pos winner))
(declare-const mine Int)
(declare-const anyone Int)
(declare-const winner Int)
(declare-const isMine Bool)
(define-fun invariant ((m Int) (a Int) (w Int) (p Bool)) Bool
 (and (>= m 0) (>= a 0) (=> (= owner 0) (= m 0))
      (= w (pick m a)) (= p (> m 0))))
(define-fun prefix () Bool
 (and (< mine pos) (< anyone pos) (invariant mine anyone winner isMine)))
(define-fun nextMine () Int (keep mine personal))
(define-fun nextPublic () Int (keep anyone publicRow))

(echo "empty queue agrees with the reference fold")
(push)
(assert (not (invariant 0 0 0 false)))
(check-sat)
(pop)

(echo "appending any ordered row preserves the reference winner and its ownership")
(push)
(assert prefix)
(assert (not (invariant nextMine nextPublic (advance winner isMine) (or isMine personal))))
(check-sat)
(pop)

(echo "a former member or an absent creator never changes either slot")
(push)
(assert (or (not member) (= creator 0)))
(assert (or (distinct nextMine mine) (distinct nextPublic anyone)))
(check-sat)
(pop)

(echo "an ownerless agent never acquires an owner-only row even for the empty text id")
(push)
(assert prefix)
(assert (= owner 0))
(assert (not shared))
(assert (distinct (pick nextMine nextPublic) anyone))
(check-sat)
(pop)

(echo "the first private row displaces an earlier shared row for its owner")
(push)
(assert prefix)
(assert (and (= mine 0) (> anyone 0) personal (not shared)))
(assert (distinct (pick nextMine nextPublic) pos))
(check-sat)
(pop)

(echo "a different computer or CLI and a paused or isolated row preserve the winner")
(push)
(assert prefix)
(assert (or (not here) (not queued) (not active)))
(assert (distinct (pick nextMine nextPublic) winner))
(check-sat)
(pop)

; Integer counts in one canonical account, after resolving aliases.
; The two partitions use the same weight before division and rounding.
(declare-const agentTotal Int)
(declare-const useTotal Int)
(declare-const weight Int)
(declare-const account Int)
(declare-const key Int)
(declare-const inWindow Bool)
(define-fun addRow ((total Int)) Int
 (+ total (ite (and (= key account) inWindow) weight 0)))
(echo "adding one weighted row to its agent and purpose preserves equal partition sums")
(push)
(assert (= agentTotal useTotal))
(assert (distinct (addRow agentTotal) (+ useTotal (ite inWindow (ite (= account key) weight 0) 0))))
(check-sat)
(pop)

(echo "a different canonical account cannot affect the window")
(push)
(assert (distinct account key))
(assert (distinct (addRow agentTotal) agentTotal))
(check-sat)
(pop)
