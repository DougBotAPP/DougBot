; Strings model sequences of UTF-16 code units. Decimal lengths are canonical
; and delimited by a colon. An equal pair of prefixes gives equal lengths.
; Apply the first claim successively to viewer, language and client. The
; remaining suffix must be the same complete path and query string.
(set-logic QF_SLIA)
(declare-const a String)
(declare-const b String)
(declare-const left String)
(declare-const right String)
(echo "one length-delimited field can be peeled without losing the next field")
(push)
(assert (= (str.len a) (str.len b)))
(assert (= (str.++ a left) (str.++ b right)))
(assert (or (distinct a b) (distinct left right)))
(check-sat)
(pop)

; Membership keys and user topics have a nonempty workspace UUID before the
; delimiter. Assume indexOf locates that delimiter. The suffix may itself contain colons.
(declare-const org String)
(assert (> (str.len org) 0))
(assert (not (str.contains org ":")))
(define-fun key () String (str.++ org ":" a))
(define-fun topic () String (str.++ "user:" key))
(echo "the suffix after the user topic prefix and workspace preserves the user ID")
(push)
(assert (> (str.len a) 0))
(assert (distinct (str.substr topic (+ (str.len org) 6) (str.len topic)) a))
(check-sat)
(pop)
(echo "the suffix after the first delimiter preserves all user ID characters")
(push)
(assert (> (str.len a) 0))
(assert (distinct (str.substr key (+ (str.len org) 1) (str.len key)) a))
(check-sat)
(pop)
