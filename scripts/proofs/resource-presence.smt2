; One database snapshot, one workspace. Distinct resource names denote
; distinct columns. Bool arrays abstract existence, not the SQL parser.
(set-logic QF_AUFLIA)
(declare-const facts (Array Int Bool))
(declare-const partial (Array Int Bool))
(declare-const k Int)
(declare-const j Int)
(define-fun put ((a (Array Int Bool)) (i Int)) (Array Int Bool)
 (store a i (select facts i)))

(echo "projecting a column preserves the answer for every other projected name")
(push)
(assert (distinct j k))
(assert (= (select partial j) (select facts j)))
(assert (distinct (select (put partial k) j) (select facts j)))
(check-sat)
(pop)

(echo "batch projection commutes even for duplicate names")
(push)
(assert (distinct (put (put partial k) j) (put (put partial j) k)))
(check-sat)
(pop)

; A negative cached existence check may skip a caller's query only
; when its predicate is a superset in the same snapshot.
(declare-const active Bool)
(declare-const deleted Bool)
(declare-const holder Bool)
(declare-const eligible Bool)
(define-fun existsAny () Bool (or active deleted))
(define-fun release () Bool (and holder existsAny))
(define-fun listable () Bool (and active eligible))
(echo "one negative check rules out a live list entry and a held deleted resource")
(push)
(assert (not existsAny))
(assert (or release listable))
(check-sat)
(pop)

(declare-const tx Bool)
(declare-const enabled Bool)
(declare-const hit Bool)
(declare-const cached Bool)
(declare-const inScope Bool)
(define-fun shared () Bool (and enabled (not tx)))
(define-fun mayRead () Bool
 (or (not shared) (ite hit cached (select facts k))))
(echo "a transactional caller can always run the full scoped query")
(push)
(assert tx)
(assert (not mayRead))
(check-sat)
(pop)

(echo "a coherent existence hint preserves the full scoped result")
(push)
(assert (=> inScope (select facts k)))
(assert (=> hit (= cached (select facts k))))
(assert (distinct (and mayRead inScope) inScope))
(check-sat)
(pop)

; Each pending load has its own identity. Zero denotes a vacated slot.
; A dispatched batch has been removed from the queue. The next miss
; after deletion gets an independent load even while old SQL is pending.
(declare-const old Int)
(declare-const fresh Int)
(declare-const current Int)
(declare-const newer Bool)
(define-fun publish ((owner Int) (slot Int) (value Bool) (prior Bool)) Bool
 (ite (and shared (= owner slot)) value prior))
(echo "a transactional read cannot publish even when it owns the slot")
(push)
(assert tx)
(assert (= current old))
(assert (distinct (publish old current inScope cached) cached))
(check-sat)
(pop)

(echo "an invalidated completion cannot repopulate an empty slot")
(push)
(assert (> old 0))
(assert (distinct (publish old 0 inScope cached) cached))
(check-sat)
(pop)

(echo "an invalidated completion cannot overtake the replacement in either order")
(push)
(assert shared)
(assert (and (> old 0) (> fresh 0) (distinct old fresh)))
(assert (or
 (distinct (publish fresh fresh newer (publish old fresh inScope cached)) newer)
 (distinct (publish old 0 inScope (publish fresh fresh newer cached)) newer)))
(check-sat)
(pop)

; Separate maps indexed by arbitrary key tokens. The user token may
; equal the directory token, including the former people-here sentinel.
(declare-const members (Array Int Int))
(declare-const directory (Array Int Int))
(declare-const memberValue Int)
(declare-const peopleValue Int)
(define-fun writeMember ((isPeople Bool) (i Int)) Int
 (ite isPeople (select directory i) (select (store members k memberValue) i)))
(define-fun writePeople ((isPeople Bool) (i Int)) Int
 (ite isPeople (select (store directory j peopleValue) i) (select members i)))
(echo "the membership and directory values remain independent for arbitrary key tokens")
(push)
(assert (or (distinct (writeMember true j) (select directory j))
            (distinct (writePeople false k) (select members k))))
(check-sat)
(pop)

; Every eligible summary has a closing boundary. The insert reads that
; existence bit in the statement snapshot, before consulting history.
(declare-const boundary Bool)
(declare-const late Bool)
(declare-const topLevel Bool)
(declare-const finished Bool)
(define-fun fold () Bool (and late topLevel finished))
(echo "skipping the session read on no boundary preserves folding in a fixed snapshot")
(push)
(assert (=> late boundary))
(assert (distinct (and boundary fold) fold))
(check-sat)
(pop)
