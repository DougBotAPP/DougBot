; One portal choice at the snapshot used by chosenNumber, before the client lock.
; Null author identifies legacy rows. A deleted account keeps its non-null id.
; Ids are arbitrary integers. The booleans describe rows matching the chooser.
(set-logic QF_LIA)
(declare-const workspace Int)
(declare-const accountWorkspace Int)
(declare-const memberWorkspace Int)
(declare-const selected Int)
(declare-const account Int)
(declare-const picked Bool)
(declare-const connected Bool)
(declare-const legacy Bool)
(declare-const member Bool)
(declare-const present Bool)
(declare-const blocked Bool)
(declare-const deleting Bool)
(declare-const listed Bool)
(declare-const owner Bool)
(declare-const admin Bool)
(declare-const connectorRole Bool)
(define-fun matches () Bool
  (and picked (= account selected) (= workspace accountWorkspace) connected))
(define-fun manages () Bool (or owner admin connectorRole))
(define-fun joined () Bool
  (and member (= memberWorkspace workspace) present (not blocked) (not deleting)))
(define-fun eligible () Bool
  (and matches (or legacy (and joined (or listed manages)))))

(echo "an eligible number is the connected selection in the same workspace")
(push)
(assert eligible)
(assert (or (not picked) (not connected) (distinct account selected) (distinct workspace accountWorkspace)))
(check-sat)
(pop)
(echo "an identified author who left or closed the account cannot authorize the number")
(push)
(assert (and (not legacy) (or (not member) (not present) blocked deleting (distinct memberWorkspace workspace))))
(assert eligible)
(check-sat)
(pop)
(echo "access removed from both the number and roles disables an identified choice")
(push)
(assert (and (not legacy) (not listed) (not manages)))
(assert eligible)
(check-sat)
(pop)
(echo "a connected legacy choice remains usable")
(push)
(assert (and matches legacy))
(assert (not eligible))
(check-sat)
(pop)

; Compare with the sequential rule when all reads observe the same state and
; getMembership is fresh. A cache entry from an earlier state does not qualify.
(define-fun sequential () Bool
  (ite (not picked) false
    (ite (or (distinct selected account) (distinct workspace accountWorkspace) (not connected)) false
      (ite legacy true
        (ite (or (not member) (distinct workspace memberWorkspace) (not present) blocked deleting) false
          (ite (and (not owner) (not admin) (not connectorRole) (not listed)) false true))))))
(echo "the joined predicate agrees with sequential checks under a fresh consistent snapshot")
(push)
(assert (distinct eligible sequential))
(check-sat)
(pop)
